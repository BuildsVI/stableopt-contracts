// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title MorphoLenderWrapper
 * @notice ERC-4626 wrapper that supplies USDC to a Morpho Blue market as a lender.
 *         Earns yield from borrowers who post mTBILL (or other) as collateral.
 *
 * mTBILL/USDC Morpho market (Ethereum):
 *   Market ID: 0x3924d0c6a624892fd2f26e1f920c30a1ccd010cc3af03e1e0678a3760aebee7a
 *   loanToken:      USDC   0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48
 *   collateralToken: mTBILL 0xDD629E5241CbC5919847783e6C96B2De4754e438
 *   oracle:         0x24B9D8158b4cA704a5724ade57cb65136177D6df
 *   irm:            0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC
 *   lltv:           945000000000000000 (94.5%)
 *
 * No KYC required to supply USDC (lenders are permissionless in Morpho Blue).
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IMorphoBlue {
    struct MarketParams {
        address loanToken;
        address collateralToken;
        address oracle;
        address irm;
        uint256 lltv;
    }
    struct Market {
        uint128 totalSupplyAssets;
        uint128 totalSupplyShares;
        uint128 totalBorrowAssets;
        uint128 totalBorrowShares;
        uint128 lastUpdate;
        uint128 fee;
    }

    function supply(
        MarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalfOf,
        bytes memory data
    ) external returns (uint256 assetsSupplied, uint256 sharesSupplied);

    function withdraw(
        MarketParams memory marketParams,
        uint256 assets,
        uint256 shares,
        address onBehalfOf,
        address receiver
    ) external returns (uint256 assetsWithdrawn, uint256 sharesWithdrawn);

    function market(bytes32 id) external view returns (Market memory m);
    function supplyShares(bytes32 id, address supplier) external view returns (uint256);
    function expectedSupplyAssets(MarketParams memory marketParams, address supplier) external view returns (uint256);
    function accrueInterest(MarketParams memory marketParams) external;
}

contract MorphoLenderWrapper {
    // ─── Constants ──────────────────────────────────────────────────────────────
    address public constant MORPHO = 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb;

    // mTBILL/USDC market params
    address public constant LOAN_TOKEN     = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48; // USDC
    address public constant COLLATERAL     = 0xDD629E5241CbC5919847783e6C96B2De4754e438; // mTBILL
    address public constant ORACLE         = 0x24B9D8158b4cA704a5724ade57cb65136177D6df;
    address public constant IRM            = 0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC;
    uint256 public constant LLTV           = 945000000000000000;
    bytes32 public constant MARKET_ID      = 0x3924d0c6a624892fd2f26e1f920c30a1ccd010cc3af03e1e0678a3760aebee7a;

    // ─── ERC-20 / ERC-4626 metadata ─────────────────────────────────────────────
    string  public constant name     = "StableOpt Morpho mTBILL Lender";
    string  public constant symbol   = "so-mTBILL-lend";
    uint8   public constant decimals = 6;

    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    address public owner;
    uint256 private _locked = 1;

    // ─── Events ─────────────────────────────────────────────────────────────────
    event Deposit(address indexed caller, address indexed receiver, uint256 assets, uint256 shares);
    event Withdraw(address indexed caller, address indexed receiver, uint256 assets, uint256 shares);

    // ─── Errors ─────────────────────────────────────────────────────────────────
    error OnlyOwner();
    error ZeroAmount();
    error InsufficientShares();
    error Reentrancy();

    modifier onlyOwner()    { if (msg.sender != owner) revert OnlyOwner(); _; }
    modifier nonReentrant() { if (_locked == 2) revert Reentrancy(); _locked = 2; _; _locked = 1; }

    constructor() {
        owner = msg.sender;
        IERC20(LOAN_TOKEN).approve(MORPHO, type(uint256).max);
    }

    // ─── ERC-4626 Interface ──────────────────────────────────────────────────────

    function asset() external pure returns (address) { return LOAN_TOKEN; }

    /**
     * @notice Deposit USDC into Morpho mTBILL/USDC lending market.
     *         We supply USDC as a lender and earn interest from mTBILL-backed borrowers.
     */
    function deposit(uint256 assets, address receiver) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        IERC20(LOAN_TOKEN).transferFrom(msg.sender, address(this), assets);

        // Supply USDC to Morpho (as lender)
        (, uint256 morphoShares) = IMorphoBlue(MORPHO).supply(
            _marketParams(), assets, 0, address(this), ""
        );

        // Wrapper shares = Morpho supply shares (1:1 tracking)
        shares = morphoShares;
        totalSupply += shares;
        balanceOf[receiver] += shares;

        emit Deposit(msg.sender, receiver, assets, shares);
    }

    /**
     * @notice Withdraw USDC from Morpho market.
     */
    function withdraw(uint256 assets, address receiver, address owner_) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        shares = convertToShares(assets);
        if (balanceOf[owner_] < shares) revert InsufficientShares();

        balanceOf[owner_] -= shares;
        totalSupply -= shares;

        IMorphoBlue(MORPHO).withdraw(_marketParams(), assets, 0, address(this), receiver);

        emit Withdraw(msg.sender, receiver, assets, shares);
    }

    /**
     * @notice Redeem wrapper shares for USDC.
     */
    function redeem(uint256 shares, address receiver, address owner_) external nonReentrant returns (uint256 assets) {
        if (shares == 0) revert ZeroAmount();
        if (balanceOf[owner_] < shares) revert InsufficientShares();

        assets = convertToAssets(shares);
        balanceOf[owner_] -= shares;
        totalSupply -= shares;

        // Withdraw exact Morpho shares (pass shares=0, assets=computed)
        IMorphoBlue(MORPHO).withdraw(_marketParams(), assets, 0, address(this), receiver);

        emit Withdraw(msg.sender, receiver, assets, shares);
    }

    // ─── Pricing ────────────────────────────────────────────────────────────────

    /**
     * @notice Total USDC assets held by this wrapper (including accrued interest).
     */
    function totalAssets() public view returns (uint256) {
        if (totalSupply == 0) return 0;
        IMorphoBlue morpho = IMorphoBlue(MORPHO);
        IMorphoBlue.Market memory m = morpho.market(MARKET_ID);
        if (m.totalSupplyShares == 0) return 0;
        uint256 ourShares = morpho.supplyShares(MARKET_ID, address(this));
        // assets = shares * totalSupplyAssets / totalSupplyShares
        return (ourShares * uint256(m.totalSupplyAssets)) / uint256(m.totalSupplyShares);
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        if (totalSupply == 0) return shares;
        uint256 ta = totalAssets();
        return (shares * ta) / totalSupply;
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        uint256 ta = totalAssets();
        if (ta == 0 || totalSupply == 0) return assets;
        return (assets * totalSupply) / ta;
    }

    function previewDeposit(uint256 assets) external view returns (uint256) {
        return convertToShares(assets);
    }

    function previewWithdraw(uint256 assets) external view returns (uint256) {
        return convertToShares(assets);
    }

    // ─── Market info ────────────────────────────────────────────────────────────

    function marketUtilization() external view returns (uint256 borrowBps) {
        IMorphoBlue.Market memory m = IMorphoBlue(MORPHO).market(MARKET_ID);
        if (m.totalSupplyAssets == 0) return 0;
        return (uint256(m.totalBorrowAssets) * 10000) / uint256(m.totalSupplyAssets);
    }

    function morphoSupplyShares() external view returns (uint256) {
        return IMorphoBlue(MORPHO).supplyShares(MARKET_ID, address(this));
    }

    // ─── Admin ───────────────────────────────────────────────────────────────────

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0));
        owner = newOwner;
    }

    function rescueToken(address token, address to, uint256 amount) external onlyOwner {
        IERC20(token).transfer(to, amount);
    }

    // ─── Internal ────────────────────────────────────────────────────────────────

    function _marketParams() internal pure returns (IMorphoBlue.MarketParams memory) {
        return IMorphoBlue.MarketParams({
            loanToken:       LOAN_TOKEN,
            collateralToken: COLLATERAL,
            oracle:          ORACLE,
            irm:             IRM,
            lltv:            LLTV
        });
    }
}
