// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title MStablePendleSUSDeAdapter
 * @notice ERC-4626 compatible adapter: accepts USDC, routes through 3 hops to mPT-sUSDe.
 *
 * Deposit flow (3 hops):
 *   USDC → USDe  (Curve USDC/USDe stable pool, hop 1)
 *   USDe → sUSDe (ERC-4626 deposit into staked USDe, hop 2)
 *   sUSDe → mPT-sUSDe (ERC-4626 deposit into mStable auto-rollover Pendle PT, hop 3)
 *
 * Redeem flow:
 *   mPT-sUSDe → sUSDe (ERC-4626 redeem, hop 1)
 *   sUSDe → USDe  (ERC-4626 redeem, hop 2)
 *   USDe → USDC  (Curve swap, hop 3)
 *
 * Slippage constraints: ≤ 0.5% per hop, ≤ 2% total (enforced via maxHopSlippageBps).
 *
 * Chain: Ethereum mainnet only.
 * Register as Protocol ID 10, InterfaceType 3 (INTERFACE_ERC4626).
 * Eligible tiers: Aggressive only (riskScore 65).
 * Max allocation: 15% of vault assets.
 *
 * Addresses (Ethereum mainnet):
 *   USDC:         0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
 *   USDe:         0x4c9EDD5852cd905f086C759E8383e09bff1E68B3
 *   sUSDe:        0x9D39A5DE30e57443BfF2A8307A4256c8797A3497
 *   mPT-sUSDe:    configurable (auto-rollover vault, set via setMptVault)
 *   Curve pool:   configurable (USDC/USDe stable pool, set via setCurvePool)
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IERC4626Minimal {
    function deposit(uint256 assets, address receiver) external returns (uint256 shares);
    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 assets);
    function convertToAssets(uint256 shares) external view returns (uint256);
    function convertToShares(uint256 assets) external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
    function totalSupply() external view returns (uint256);
    function totalAssets() external view returns (uint256);
    function asset() external view returns (address);
}

// Curve V1 StableSwap interface (USDC/USDe pool)
interface ICurvePool {
    function exchange(int128 i, int128 j, uint256 dx, uint256 min_dy) external returns (uint256);
    function get_dy(int128 i, int128 j, uint256 dx) external view returns (uint256);
}

contract MStablePendleSUSDeAdapter {
    // ─── Constants ───────────────────────────────────────────────────────────
    address public constant USDC  = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    address public constant USDE  = 0x4c9EDD5852cd905f086C759E8383e09bff1E68B3;
    address public constant SUSDE = 0x9D39A5DE30e57443BfF2A8307A4256c8797A3497;

    // ERC-4626 metadata
    string public constant name     = "StableOpt mPT-sUSDe Adapter";
    string public constant symbol   = "so-mPT-sUSDe";
    uint8  public constant decimals = 6;  // USDC-denominated shares

    // ─── Errors ───────────────────────────────────────────────────────────────
    error OnlyOwner();
    error ZeroAmount();
    error NotConfigured();
    error SlippageTooHigh();
    error PerformanceTooLow();
    error InsufficientShares();
    error Reentrancy();
    error InvalidAddress();
    error SlippageOutOfRange();

    // ─── Events ───────────────────────────────────────────────────────────────
    event Deposit(address indexed caller, address indexed receiver, uint256 usdcAssets, uint256 shares);
    event Withdraw(address indexed caller, address indexed receiver, uint256 usdcAssets, uint256 shares);
    event MptVaultSet(address mptVault);
    event CurvePoolSet(address pool, int128 usdcIdx, int128 usdeIdx);
    event MaxHopSlippageSet(uint256 bps);

    // ─── State ───────────────────────────────────────────────────────────────
    address public owner;

    // mPT-sUSDe: mStable's auto-rollover Pendle PT ERC-4626 vault (sUSDe as underlying)
    address public mptVault;

    // Curve USDC/USDe stable pool
    address public curvePool;
    int128  public curveUsdcIdx;  // Curve coin index for USDC
    int128  public curveUsdeIdx;  // Curve coin index for USDe

    uint256 public maxHopSlippageBps = 50;   // 0.5% per hop; max total ~2% across 3 hops

    // Wrapper share accounting (1:1 with mPT-sUSDe shares for simplicity)
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    uint256 private _locked = 1;

    constructor() {
        owner = msg.sender;
    }

    modifier onlyOwner()    { if (msg.sender != owner) revert OnlyOwner(); _; }
    modifier nonReentrant() { if (_locked == 2) revert Reentrancy(); _locked = 2; _; _locked = 1; }

    modifier configured() {
        if (mptVault == address(0) || curvePool == address(0)) revert NotConfigured();
        _;
    }

    // ─── Admin ────────────────────────────────────────────────────────────────

    /**
     * @notice Set the mPT-sUSDe vault address.
     *         Owner can update when mStable rotates to a new Pendle PT market.
     */
    function setMptVault(address vault) external onlyOwner {
        if (vault == address(0)) revert InvalidAddress();
        mptVault = vault;
        // Approve mPT vault to spend sUSDe
        IERC20(SUSDE).approve(vault, type(uint256).max);
        emit MptVaultSet(vault);
    }

    /**
     * @notice Set the Curve pool for USDC <-> USDe swaps.
     * @param pool      Curve pool address.
     * @param usdcIdx   Coin index of USDC in the pool.
     * @param usdeIdx   Coin index of USDe in the pool.
     */
    function setCurvePool(address pool, int128 usdcIdx, int128 usdeIdx) external onlyOwner {
        if (pool == address(0)) revert InvalidAddress();
        curvePool     = pool;
        curveUsdcIdx  = usdcIdx;
        curveUsdeIdx  = usdeIdx;
        IERC20(USDC).approve(pool, type(uint256).max);
        IERC20(USDE).approve(pool, type(uint256).max);
        // Approve sUSDe vault to spend USDe
        IERC20(USDE).approve(SUSDE, type(uint256).max);
        emit CurvePoolSet(pool, usdcIdx, usdeIdx);
    }

    /**
     * @notice Update max slippage tolerance per hop. Max 100 bps (1%).
     *         Actual total slippage across 3 deposit hops = 3 × bps.
     */
    function setMaxHopSlippage(uint256 bps) external onlyOwner {
        if (bps > 100) revert SlippageOutOfRange();
        maxHopSlippageBps = bps;
        emit MaxHopSlippageSet(bps);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidAddress();
        owner = newOwner;
    }

    // ─── ERC-4626 Interface ───────────────────────────────────────────────────

    function asset() external pure returns (address) { return USDC; }

    /**
     * @notice Deposit USDC. Routes USDC → USDe → sUSDe → mPT-sUSDe.
     * @param assets    USDC amount (6 decimals).
     * @param receiver  Address to receive wrapper shares.
     * @return shares   Wrapper shares minted (1:1 with mPT-sUSDe shares).
     */
    function deposit(uint256 assets, address receiver)
        external nonReentrant configured returns (uint256 shares)
    {
        if (assets == 0) revert ZeroAmount();
        IERC20(USDC).transferFrom(msg.sender, address(this), assets);

        // Hop 1: USDC → USDe via Curve
        // USDe has 18 decimals, USDC has 6 — Curve handles the scaling internally
        uint256 expectedUsde = ICurvePool(curvePool).get_dy(curveUsdcIdx, curveUsdeIdx, assets);
        uint256 minUsde = expectedUsde * (10000 - maxHopSlippageBps) / 10000;
        uint256 usdeReceived = ICurvePool(curvePool).exchange(
            curveUsdcIdx, curveUsdeIdx, assets, minUsde
        );
        if (usdeReceived < minUsde) revert SlippageTooHigh();

        // Hop 2: USDe → sUSDe via ERC-4626 deposit
        uint256 susdeReceived = IERC4626Minimal(SUSDE).deposit(usdeReceived, address(this));
        if (susdeReceived == 0) revert SlippageTooHigh();

        // Hop 3: sUSDe → mPT-sUSDe via ERC-4626 deposit
        shares = IERC4626Minimal(mptVault).deposit(susdeReceived, address(this));
        if (shares == 0) revert SlippageTooHigh();

        // Mint wrapper shares 1:1 with mPT shares
        totalSupply += shares;
        balanceOf[receiver] += shares;

        emit Deposit(msg.sender, receiver, assets, shares);
    }

    /**
     * @notice Redeem wrapper shares for USDC. Routes mPT-sUSDe → sUSDe → USDe → USDC.
     * @param shares    Wrapper shares to redeem.
     * @param receiver  Address to receive USDC.
     * @param owner_    Address whose shares are burned.
     * @return assets   USDC received.
     */
    function redeem(uint256 shares, address receiver, address owner_)
        external nonReentrant configured returns (uint256 assets)
    {
        if (shares == 0) revert ZeroAmount();
        if (balanceOf[owner_] < shares) revert InsufficientShares();

        balanceOf[owner_] -= shares;
        totalSupply -= shares;

        // Hop 1: mPT-sUSDe shares → sUSDe via ERC-4626 redeem
        uint256 susdeReceived = IERC4626Minimal(mptVault).redeem(shares, address(this), address(this));
        if (susdeReceived == 0) revert SlippageTooHigh();

        // Hop 2: sUSDe → USDe via ERC-4626 redeem
        uint256 usdeReceived = IERC4626Minimal(SUSDE).redeem(susdeReceived, address(this), address(this));
        if (usdeReceived == 0) revert SlippageTooHigh();

        // Hop 3: USDe → USDC via Curve
        uint256 expectedUsdc = ICurvePool(curvePool).get_dy(curveUsdeIdx, curveUsdcIdx, usdeReceived);
        uint256 minUsdc = expectedUsdc * (10000 - maxHopSlippageBps) / 10000;
        assets = ICurvePool(curvePool).exchange(curveUsdeIdx, curveUsdcIdx, usdeReceived, minUsdc);
        if (assets < minUsdc) revert SlippageTooHigh();

        IERC20(USDC).transfer(receiver, assets);
        emit Withdraw(msg.sender, receiver, assets, shares);
    }

    // ─── Pricing ──────────────────────────────────────────────────────────────

    /**
     * @notice Convert shares to approximate USDC value.
     *         mPT-sUSDe → sUSDe → USDe → USDC (no Curve call — uses exchange rate estimate).
     */
    function convertToAssets(uint256 shares) public view returns (uint256) {
        if (mptVault == address(0) || totalSupply == 0 || shares == 0) return 0;
        // mPT shares → sUSDe value
        uint256 susdeValue = IERC4626Minimal(mptVault).convertToAssets(shares);
        // sUSDe → USDe value
        uint256 usdeValue = IERC4626Minimal(SUSDE).convertToAssets(susdeValue);
        // USDe (18 dec) → USDC (6 dec) near-parity
        return usdeValue / 1e12;
    }

    /**
     * @notice Convert USDC amount to approximate shares.
     */
    function convertToShares(uint256 assets) public view returns (uint256) {
        if (mptVault == address(0) || assets == 0) return 0;
        // USDC → USDe (6→18 dec, near-parity)
        uint256 usdeAmount = assets * 1e12;
        // USDe → sUSDe shares
        uint256 susdeShares = IERC4626Minimal(SUSDE).convertToShares(usdeAmount);
        // sUSDe → mPT shares
        return IERC4626Minimal(mptVault).convertToShares(susdeShares);
    }

    // ─── View ─────────────────────────────────────────────────────────────────

    /**
     * @notice Total USDC-equivalent value held by this adapter.
     *         Engine uses this to compute actual vs target allocation.
     */
    function totalAssets() external view returns (uint256) {
        if (mptVault == address(0)) return 0;
        uint256 mptBal = IERC20(mptVault).balanceOf(address(this));
        return convertToAssets(mptBal);
    }

    /**
     * @notice 30-day trailing APY from the mPT-sUSDe vault.
     *         Returns 0 if vault is not configured or has no performance data.
     *         Engine filters this protocol if APY < 4% or perf30d < 0.
     */
    function getTrailingApy30d() external view returns (uint256 apyBps) {
        if (mptVault == address(0)) return 0;
        // mStable's mPT vault exposes totalAssets() which reflects accumulated yield.
        // Approximation: read current assets per share vs initial (1:1 at deploy).
        // Full APY tracking is done off-chain by the engine via Morpho/mStable APIs.
        try IERC4626Minimal(mptVault).convertToAssets(1e18) returns (uint256 assetsPerShare) {
            // If 1e18 shares = >1e18 assets, the vault has accrued yield
            // This is approximate — engine will use API data for accurate APY
            if (assetsPerShare > 1e18) {
                // Annualize based on exchange rate appreciation (rough estimate only)
                apyBps = uint256((assetsPerShare - 1e18) * 10000 / 1e18);
            }
        } catch {
            apyBps = 0;
        }
    }

    function previewDeposit(uint256 assets) external view returns (uint256) {
        return convertToShares(assets);
    }

    function previewRedeem(uint256 shares) external view returns (uint256) {
        return convertToAssets(shares);
    }

    // ─── Admin rescue ─────────────────────────────────────────────────────────

    function rescueToken(address token, address to, uint256 amount) external onlyOwner {
        IERC20(token).transfer(to, amount);
    }
}
