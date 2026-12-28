// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title GAIBSAIDWrapper
 * @notice ERC-4626 compatible wrapper that accepts USDC, swaps to AID via Curve,
 *         deposits into GAIB's sAID vault, and reverses on withdrawal.
 *
 * Pool layout (Curve NG, Ethereum):
 *   coin[0] = USDC  0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
 *   coin[1] = AID   0x18F52B3fb465118731d9e0d276d4Eb3599D57596
 *
 * ⚠️  LIQUIDITY WARNING: The AID/USDC Curve pool had ~5 443 USDC depth at deploy time.
 *     Large allocations will cause excessive slippage. Use the engine's liquidity check
 *     before calling depositToProtocol().
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IERC4626Minimal {
    function deposit(uint256 assets, address receiver) external returns (uint256 shares);
    function withdraw(uint256 assets, address receiver, address owner) external returns (uint256 shares);
    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 assets);
    function convertToAssets(uint256 shares) external view returns (uint256);
    function convertToShares(uint256 assets) external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
    function totalSupply() external view returns (uint256);
    function asset() external view returns (address);
}

interface ICurveNG {
    // coin[0]=USDC, coin[1]=AID
    function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy, address receiver) external returns (uint256);
    function get_dy(int128 i, int128 j, uint256 dx) external view returns (uint256);
    function balances(uint256 i) external view returns (uint256);
}

contract GAIBSAIDWrapper {
    // ─── Constants ──────────────────────────────────────────────────────────────
    address public constant USDC      = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address public constant AID       = 0x18F52B3fb465118731d9e0d276d4Eb3599D57596;
    address public constant SAID      = 0xB3B3c527BA57cd61648e2EC2F5e006A0B390A9F8;
    address public constant AID_POOL  = 0xC4Ad0f4a231E8071dCCcbbaDfcdF78935d7C41c3; // Curve NG

    int128  public constant USDC_IDX  = 0;  // coin[0] in pool
    int128  public constant AID_IDX   = 1;  // coin[1] in pool

    uint256 public constant PRECISION = 1e18;
    uint256 public constant USDC_SCALE = 1e12; // 1e18 / 1e6

    // ─── State ──────────────────────────────────────────────────────────────────
    string  public constant name     = "StableOpt GAIB sAID Wrapper";
    string  public constant symbol   = "so-sAID";
    uint8   public constant decimals = 6;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    address public owner;
    uint256 public maxSlippageBps = 150; // 1.5% default slippage tolerance
    uint256 private _locked = 1;

    // ─── Events ─────────────────────────────────────────────────────────────────
    event Deposit(address indexed caller, address indexed receiver, uint256 assets, uint256 shares);
    event Withdraw(address indexed caller, address indexed receiver, uint256 assets, uint256 shares);
    event SlippageUpdated(uint256 newBps);

    // ─── Errors ─────────────────────────────────────────────────────────────────
    error OnlyOwner();
    error ZeroAmount();
    error SlippageTooHigh();
    error InsufficientShares();
    error SwapFailed();
    error Reentrancy();

    modifier onlyOwner() { if (msg.sender != owner) revert OnlyOwner(); _; }
    modifier nonReentrant() { if (_locked == 2) revert Reentrancy(); _locked = 2; _; _locked = 1; }

    constructor() {
        owner = msg.sender;
        // Approve Curve pool to spend AID and USDC
        IERC20(USDC).approve(AID_POOL, type(uint256).max);
        IERC20(AID).approve(AID_POOL, type(uint256).max);
        // Approve sAID vault to spend AID
        IERC20(AID).approve(SAID, type(uint256).max);
    }

    // ─── ERC-4626 Interface ──────────────────────────────────────────────────────

    function asset() external pure returns (address) { return USDC; }

    /**
     * @notice Deposit USDC, receive wrapper shares.
     *         Flow: USDC → AID (Curve) → sAID (GAIB vault)
     */
    function deposit(uint256 assets, address receiver) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        IERC20(USDC).transferFrom(msg.sender, address(this), assets);

        // 1. Swap USDC → AID via Curve
        uint256 expectedAid = ICurveNG(AID_POOL).get_dy(USDC_IDX, AID_IDX, assets);
        uint256 minAid = expectedAid * (10000 - maxSlippageBps) / 10000;
        uint256 aidReceived = ICurveNG(AID_POOL).exchange(USDC_IDX, AID_IDX, assets, minAid, address(this));

        // 2. Deposit AID into sAID vault
        uint256 saidShares = IERC4626Minimal(SAID).deposit(aidReceived, address(this));

        // 3. Mint wrapper shares = sAID shares (1:1 tracking)
        shares = saidShares;
        totalSupply += shares;
        balanceOf[receiver] += shares;

        emit Deposit(msg.sender, receiver, assets, shares);
    }

    /**
     * @notice Withdraw USDC by burning wrapper shares.
     *         Flow: sAID shares → AID (redeem) → USDC (Curve)
     */
    function withdraw(uint256 assets, address receiver, address owner_) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        shares = convertToShares(assets);
        if (shares == 0) revert ZeroAmount();
        _burnAndSwap(shares, assets, receiver, owner_);
        emit Withdraw(msg.sender, receiver, assets, shares);
    }

    /**
     * @notice Redeem shares for USDC.
     */
    function redeem(uint256 shares, address receiver, address owner_) external nonReentrant returns (uint256 assets) {
        if (shares == 0) revert ZeroAmount();
        assets = convertToAssets(shares);
        _burnAndSwap(shares, assets, receiver, owner_);
        emit Withdraw(msg.sender, receiver, assets, shares);
    }

    function _burnAndSwap(uint256 shares, uint256 minUsdcOut, address receiver, address owner_) internal {
        if (balanceOf[owner_] < shares) revert InsufficientShares();
        balanceOf[owner_] -= shares;
        totalSupply -= shares;

        // 1. Redeem sAID shares for AID
        uint256 aidReceived = IERC4626Minimal(SAID).redeem(shares, address(this), address(this));

        // 2. Swap AID → USDC via Curve
        uint256 minUsdc = minUsdcOut * (10000 - maxSlippageBps) / 10000;
        uint256 usdcOut = ICurveNG(AID_POOL).exchange(AID_IDX, USDC_IDX, aidReceived, minUsdc, receiver);
        if (usdcOut == 0) revert SwapFailed();
    }

    // ─── Pricing ────────────────────────────────────────────────────────────────

    /**
     * @notice Convert wrapper shares → USDC value.
     *         Uses sAID.convertToAssets() for AID amount, then Curve spot for USDC.
     */
    function convertToAssets(uint256 shares) public view returns (uint256) {
        if (totalSupply == 0 || shares == 0) return 0;
        // How much AID these shares are worth via sAID vault
        uint256 aidValue = IERC4626Minimal(SAID).convertToAssets(shares);
        if (aidValue == 0) return 0;
        // Convert AID → USDC via Curve spot price (1 AID → X USDC)
        return _aidToUsdcSpot(aidValue);
    }

    /**
     * @notice Convert USDC amount → wrapper shares.
     */
    function convertToShares(uint256 assets) public view returns (uint256) {
        if (totalSupply == 0) return assets; // initial: 1:1 with sAID shares (approx)
        // How much AID assets USDC would buy
        uint256 aidAmount = _usdcToAidSpot(assets);
        if (aidAmount == 0) return 0;
        // How many sAID shares that AID represents
        return IERC4626Minimal(SAID).convertToShares(aidAmount);
    }

    /// @dev AID → USDC spot via Curve get_dy (read-only, no trade)
    function _aidToUsdcSpot(uint256 aidAmount) internal view returns (uint256) {
        try ICurveNG(AID_POOL).get_dy(AID_IDX, USDC_IDX, aidAmount) returns (uint256 usdcOut) {
            return usdcOut;
        } catch {
            return 0;
        }
    }

    /// @dev USDC → AID spot via Curve get_dy
    function _usdcToAidSpot(uint256 usdcAmount) internal view returns (uint256) {
        try ICurveNG(AID_POOL).get_dy(USDC_IDX, AID_IDX, usdcAmount) returns (uint256 aidOut) {
            return aidOut;
        } catch {
            return 0;
        }
    }

    // ─── View ────────────────────────────────────────────────────────────────────

    function totalAssets() external view returns (uint256) {
        uint256 saidBal = IERC20(SAID).balanceOf(address(this));
        return convertToAssets(saidBal);
    }

    /// @notice Curve pool USDC liquidity — engine should check before large deposits
    function poolUsdcLiquidity() external view returns (uint256) {
        return ICurveNG(AID_POOL).balances(uint256(int256(USDC_IDX)));
    }

    function previewDeposit(uint256 assets) external view returns (uint256) {
        uint256 aidOut = _usdcToAidSpot(assets);
        return IERC4626Minimal(SAID).convertToShares(aidOut);
    }

    function previewWithdraw(uint256 assets) external view returns (uint256) {
        return convertToShares(assets);
    }

    // ─── Admin ───────────────────────────────────────────────────────────────────

    function setMaxSlippage(uint256 bps) external onlyOwner {
        require(bps <= 500, "Max 5%");
        maxSlippageBps = bps;
        emit SlippageUpdated(bps);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0));
        owner = newOwner;
    }

    /// @notice Emergency: sweep any stuck tokens
    function rescueToken(address token, address to, uint256 amount) external onlyOwner {
        IERC20(token).transfer(to, amount);
    }
}
