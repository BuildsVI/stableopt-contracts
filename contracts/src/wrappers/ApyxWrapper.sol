// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title ApyxWrapper
 * @notice ERC-4626 compatible wrapper: accepts USDC, swaps to apxUSD via Uniswap V3,
 *         then deposits into the apyUSD vault (ERC-4626, underlying=apxUSD).
 *
 * Tokens (Ethereum mainnet):
 *   USDC   0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
 *   apxUSD 0x98A878b1Cd98131B271883B390f68D2c90674665
 *   apyUSD 0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A  (ERC-4626, underlying=apxUSD)
 *
 * ⚠️  DEPLOYMENT BLOCKED — do not deploy until:
 *   1. A USDC/apxUSD Uniswap V3 pool with ≥$500K liquidity exists on Ethereum.
 *      Set poolFee to match the actual pool fee tier (500 = 0.05%, 3000 = 0.3%).
 *   2. apyUSD.redeem() withdrawal cooldown situation is resolved OR vault uses only
 *      a small allocation capped so liquidity buffer covers all exits.
 *
 * See PROTOCOL_INTEGRATION_STATUS.md → Protocol ID 9 for full context.
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
    function decimals() external view returns (uint8);
}

interface IERC4626Minimal {
    function deposit(uint256 assets, address receiver) external returns (uint256 shares);
    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 assets);
    function convertToAssets(uint256 shares) external view returns (uint256);
    function convertToShares(uint256 assets) external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
    function totalSupply() external view returns (uint256);
    function asset() external view returns (address);
    function totalAssets() external view returns (uint256);
}

// Uniswap V3 SwapRouter02
interface ISwapRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24  fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }
    function exactInputSingle(ExactInputSingleParams calldata params) external returns (uint256 amountOut);
}

// Uniswap V3 Quoter for price estimation
interface IQuoterV2 {
    function quoteExactInputSingle(
        address tokenIn,
        address tokenOut,
        uint24  fee,
        uint256 amountIn,
        uint160 sqrtPriceLimitX96
    ) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

contract ApyxWrapper {
    // ─── Constants ──────────────────────────────────────────────────────────────
    address public constant USDC      = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address public constant APXUSD    = 0x98A878b1Cd98131B271883B390f68D2c90674665;
    address public constant APYUSD    = 0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A;

    // Uniswap V3 Router02 — same address on Ethereum, Base, Arbitrum
    address public constant SWAP_ROUTER = 0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45;

    // ─── State ──────────────────────────────────────────────────────────────────
    string  public constant name     = "StableOpt Apyx apyUSD Wrapper";
    string  public constant symbol   = "so-apyUSD";
    uint8   public constant decimals = 6;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    address public owner;
    uint24  public poolFee        = 500;    // 0.05% — update to match actual pool fee tier
    uint256 public maxSlippageBps = 100;    // 1% default slippage tolerance
    uint256 private _locked       = 1;

    // ─── Events ─────────────────────────────────────────────────────────────────
    event Deposit(address indexed caller, address indexed receiver, uint256 assets, uint256 shares);
    event Withdraw(address indexed caller, address indexed receiver, uint256 assets, uint256 shares);
    event PoolFeeUpdated(uint24 newFee);
    event SlippageUpdated(uint256 newBps);

    // ─── Errors ─────────────────────────────────────────────────────────────────
    error OnlyOwner();
    error ZeroAmount();
    error InsufficientShares();
    error SwapFailed();
    error Reentrancy();

    modifier onlyOwner()    { if (msg.sender != owner) revert OnlyOwner(); _; }
    modifier nonReentrant() { if (_locked == 2) revert Reentrancy(); _locked = 2; _; _locked = 1; }

    constructor() {
        owner = msg.sender;
        // Approve SwapRouter to spend USDC (for swapping USDC → apxUSD)
        IERC20(USDC).approve(SWAP_ROUTER,   type(uint256).max);
        // Approve SwapRouter to spend apxUSD (for swapping apxUSD → USDC on withdraw)
        IERC20(APXUSD).approve(SWAP_ROUTER, type(uint256).max);
        // Approve apyUSD vault to spend apxUSD
        IERC20(APXUSD).approve(APYUSD,      type(uint256).max);
    }

    // ─── ERC-4626 Interface ──────────────────────────────────────────────────────

    function asset() external pure returns (address) { return USDC; }

    /**
     * @notice Deposit USDC, receive wrapper shares.
     *         Flow: USDC → apxUSD (Uniswap V3) → apyUSD vault (ERC-4626 deposit)
     */
    function deposit(uint256 assets, address receiver) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        IERC20(USDC).transferFrom(msg.sender, address(this), assets);

        // 1. Swap USDC → apxUSD via Uniswap V3
        // apxUSD has 18 decimals vs USDC 6 decimals — minOut scaled accordingly
        uint256 minApxOut = _scaleUsdcToApx(assets) * (10000 - maxSlippageBps) / 10000;
        uint256 apxReceived = ISwapRouter(SWAP_ROUTER).exactInputSingle(
            ISwapRouter.ExactInputSingleParams({
                tokenIn:           USDC,
                tokenOut:          APXUSD,
                fee:               poolFee,
                recipient:         address(this),
                amountIn:          assets,
                amountOutMinimum:  minApxOut,
                sqrtPriceLimitX96: 0
            })
        );
        if (apxReceived == 0) revert SwapFailed();

        // 2. Deposit apxUSD into apyUSD vault
        uint256 apyShares = IERC4626Minimal(APYUSD).deposit(apxReceived, address(this));

        // 3. Mint wrapper shares (1:1 with apyUSD shares)
        shares = apyShares;
        totalSupply += shares;
        balanceOf[receiver] += shares;

        emit Deposit(msg.sender, receiver, assets, shares);
    }

    /**
     * @notice Redeem wrapper shares for USDC.
     *         Flow: apyUSD shares → apxUSD (redeem) → USDC (Uniswap V3)
     *
     * ⚠️  apyUSD has a ~30-day withdrawal cooldown. The vault contract calls redeem()
     *     which may return apxUSD_unlock tokens instead of apxUSD directly.
     *     If redeem() reverts or returns 0, the engine should not allocate here
     *     until the cooldown issue is resolved.
     */
    function redeem(uint256 shares, address receiver, address owner_) external nonReentrant returns (uint256 assets) {
        if (shares == 0) revert ZeroAmount();
        if (balanceOf[owner_] < shares) revert InsufficientShares();

        balanceOf[owner_] -= shares;
        totalSupply -= shares;

        // 1. Redeem apyUSD shares → apxUSD (may require cooldown — see note above)
        uint256 apxReceived = IERC4626Minimal(APYUSD).redeem(shares, address(this), address(this));
        if (apxReceived == 0) revert SwapFailed();

        // 2. Swap apxUSD → USDC via Uniswap V3
        uint256 minUsdc = _scaleApxToUsdc(apxReceived) * (10000 - maxSlippageBps) / 10000;
        assets = ISwapRouter(SWAP_ROUTER).exactInputSingle(
            ISwapRouter.ExactInputSingleParams({
                tokenIn:           APXUSD,
                tokenOut:          USDC,
                fee:               poolFee,
                recipient:         receiver,
                amountIn:          apxReceived,
                amountOutMinimum:  minUsdc,
                sqrtPriceLimitX96: 0
            })
        );
        if (assets == 0) revert SwapFailed();

        emit Withdraw(msg.sender, receiver, assets, shares);
    }

    function withdraw(uint256 assets, address receiver, address owner_) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        shares = convertToShares(assets);
        if (shares == 0) revert ZeroAmount();
        if (balanceOf[owner_] < shares) revert InsufficientShares();

        balanceOf[owner_] -= shares;
        totalSupply -= shares;

        uint256 apxReceived = IERC4626Minimal(APYUSD).redeem(shares, address(this), address(this));
        if (apxReceived == 0) revert SwapFailed();

        uint256 minUsdc = assets * (10000 - maxSlippageBps) / 10000;
        uint256 usdcOut = ISwapRouter(SWAP_ROUTER).exactInputSingle(
            ISwapRouter.ExactInputSingleParams({
                tokenIn:           APXUSD,
                tokenOut:          USDC,
                fee:               poolFee,
                recipient:         receiver,
                amountIn:          apxReceived,
                amountOutMinimum:  minUsdc,
                sqrtPriceLimitX96: 0
            })
        );
        if (usdcOut == 0) revert SwapFailed();

        emit Withdraw(msg.sender, receiver, usdcOut, shares);
    }

    // ─── Pricing ────────────────────────────────────────────────────────────────

    function convertToAssets(uint256 shares) public view returns (uint256) {
        if (totalSupply == 0 || shares == 0) return 0;
        // apyUSD value in apxUSD, then convert apxUSD → USDC at near-parity (both ~$1)
        uint256 apxValue = IERC4626Minimal(APYUSD).convertToAssets(shares);
        return _scaleApxToUsdc(apxValue);
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        if (totalSupply == 0) return assets;
        uint256 apxAmount = _scaleUsdcToApx(assets);
        return IERC4626Minimal(APYUSD).convertToShares(apxAmount);
    }

    // apxUSD has 18 decimals, USDC has 6 — scale USDC → apxUSD (×1e12)
    function _scaleUsdcToApx(uint256 usdcAmount) internal pure returns (uint256) {
        return usdcAmount * 1e12;
    }

    // Scale apxUSD → USDC (÷1e12), both ~$1 peg
    function _scaleApxToUsdc(uint256 apxAmount) internal pure returns (uint256) {
        return apxAmount / 1e12;
    }

    // ─── View ────────────────────────────────────────────────────────────────────

    function totalAssets() external view returns (uint256) {
        uint256 apyBal  = IERC20(APYUSD).balanceOf(address(this));
        return convertToAssets(apyBal);
    }

    function previewDeposit(uint256 assets) external view returns (uint256) {
        uint256 apxAmount = _scaleUsdcToApx(assets);
        return IERC4626Minimal(APYUSD).convertToShares(apxAmount);
    }

    function previewRedeem(uint256 shares) external view returns (uint256) {
        return convertToAssets(shares);
    }

    // ─── Admin ───────────────────────────────────────────────────────────────────

    function setPoolFee(uint24 fee) external onlyOwner {
        require(fee == 100 || fee == 500 || fee == 3000 || fee == 10000, "Invalid fee tier");
        poolFee = fee;
        emit PoolFeeUpdated(fee);
    }

    function setMaxSlippage(uint256 bps) external onlyOwner {
        require(bps <= 500, "Max 5%");
        maxSlippageBps = bps;
        emit SlippageUpdated(bps);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0));
        owner = newOwner;
    }

    function rescueToken(address token, address to, uint256 amount) external onlyOwner {
        IERC20(token).transfer(to, amount);
    }
}
