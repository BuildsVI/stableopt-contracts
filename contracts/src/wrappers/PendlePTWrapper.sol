// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/**
 * @title PendlePTWrapper
 * @notice ERC-4626 wrapper that buys Pendle PT tokens with USDC for fixed yield.
 *
 * How it works:
 *   - deposit(USDC)  → buy PT via Pendle Router V4 (USDC → PT at discount)
 *   - withdraw(USDC) → sell PT back via Pendle Router (before maturity, at current price)
 *   - At maturity    → redeem YT+PT for underlying USDC
 *
 * Shares are 1:1 with PT tokens held by this wrapper.
 * Share price tracks the PT market price (discount to par, approaching 1 USDC at maturity).
 *
 * Owner can rotate the target market when the current one expires.
 *
 * Pendle Router V4 (Ethereum + Base + Arbitrum): 0x888888888889758F76e7103c6CbF23ABbF58F946
 */

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IPendleMarket {
    function readTokens() external view returns (address sy, address pt, address yt);
    function expiry() external view returns (uint256);
    function isExpired() external view returns (bool);
    function getSyAmountOut(address tokenIn, uint256 netTokenIn) external view returns (uint256 amountOut);
    // Used to get PT price
    function readState(address router) external view returns (
        int256 totalPt, int256 totalSy, int256 totalLp,
        address treasury, int256 scalarRoot, uint256 expiry_,
        uint256 lnFeeRateRoot, uint256 reserveFeePercent, uint256 lastLnImpliedRate
    );
}

interface IPendleRouter {
    struct ApproxParams {
        uint256 guessMin;
        uint256 guessMax;
        uint256 guessOffchain;
        uint256 maxIteration;
        uint256 eps;
    }
    struct SwapData {
        uint8 swapType;    // 0 = NONE
        address extRouter;
        bytes extCalldata;
        bool needScale;
    }
    struct TokenInput {
        address tokenIn;
        uint256 netTokenIn;
        address tokenMintSy;
        address pendleSwap;
        SwapData swapData;
    }
    struct TokenOutput {
        address tokenOut;
        uint256 minTokenOut;
        address tokenRedeemSy;
        address pendleSwap;
        SwapData swapData;
    }
    struct LimitOrderData {
        address limitRouter;
        uint256 epsSkipMarket;
        bytes normalFills;
        bytes flashFills;
        bytes optData;
    }

    function swapExactTokenForPt(
        address receiver,
        address market,
        uint256 minPtOut,
        ApproxParams calldata guessPtOut,
        TokenInput calldata input,
        LimitOrderData calldata limit
    ) external payable returns (uint256 netPtOut, uint256 netSyFee, uint256 netSyInterm);

    function swapExactPtForToken(
        address receiver,
        address market,
        uint256 exactPtIn,
        TokenOutput calldata output,
        LimitOrderData calldata limit
    ) external returns (uint256 netTokenOut, uint256 netSyFee, uint256 netSyInterm);

    function redeemPyToToken(
        address receiver,
        address yt,
        uint256 netPyIn,
        TokenOutput calldata output
    ) external returns (uint256 netTokenOut, uint256 netSyFee);
}

interface IPendleSY {
    function deposit(address receiver, address tokenIn, uint256 amountTokenToDeposit, uint256 minSharesOut) external payable returns (uint256 amountSharesOut);
    function redeem(address receiver, uint256 amountSharesToRedeem, address tokenOut, uint256 minTokenOut, bool burnFromInternalBalance) external returns (uint256 amountTokenOut);
    function getTokensIn() external view returns (address[] memory res);
    function getTokensOut() external view returns (address[] memory res);
}

contract PendlePTWrapper {
    // ─── Constants ──────────────────────────────────────────────────────────────
    address public constant ROUTER       = 0x888888888889758F76e7103c6CbF23ABbF58F946;
    address public constant USDC         = 0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48;
    uint256 public constant MAX_SLIPPAGE = 200; // 2% max slippage

    // ─── State ──────────────────────────────────────────────────────────────────
    string  public constant name     = "StableOpt Pendle PT Wrapper";
    string  public constant symbol   = "so-PT";
    uint8   public constant decimals = 6;

    uint256 public totalSupply; // = total PT tokens held (1:1 shares)
    mapping(address => uint256) public balanceOf;

    address public owner;
    address public currentMarket;    // Pendle market address
    address public currentPT;        // PT token for currentMarket
    address public currentYT;        // YT token for currentMarket
    address public currentSY;        // SY token for currentMarket
    uint256 public slippageBps;      // Swap slippage tolerance

    uint256 private _locked = 1;

    // ─── Events ─────────────────────────────────────────────────────────────────
    event Deposit(address indexed caller, address indexed receiver, uint256 assets, uint256 shares);
    event Withdraw(address indexed caller, address indexed receiver, uint256 assets, uint256 shares);
    event MarketRotated(address indexed oldMarket, address indexed newMarket);

    // ─── Errors ─────────────────────────────────────────────────────────────────
    error OnlyOwner();
    error ZeroAmount();
    error InsufficientShares();
    error NoMarketSet();
    error Reentrancy();
    error MarketExpired();

    modifier onlyOwner()    { if (msg.sender != owner) revert OnlyOwner(); _; }
    modifier nonReentrant() { if (_locked == 2) revert Reentrancy(); _locked = 2; _; _locked = 1; }

    constructor(address market_) {
        owner = msg.sender;
        slippageBps = 150; // 1.5% default
        if (market_ != address(0)) {
            _setMarket(market_);
        }
        IERC20(USDC).approve(ROUTER, type(uint256).max);
    }

    // ─── ERC-4626 Interface ──────────────────────────────────────────────────────

    function asset() external pure returns (address) { return USDC; }

    /**
     * @notice Deposit USDC, buy PT tokens at current market discount.
     *         More PT per USDC = more yield if held to maturity.
     */
    function deposit(uint256 assets, address receiver) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        if (currentMarket == address(0)) revert NoMarketSet();
        if (IPendleMarket(currentMarket).isExpired()) revert MarketExpired();

        IERC20(USDC).transferFrom(msg.sender, address(this), assets);

        // Build swap input: USDC → PT
        IPendleRouter.TokenInput memory input = IPendleRouter.TokenInput({
            tokenIn: USDC,
            netTokenIn: assets,
            tokenMintSy: USDC,   // SY mints from USDC directly
            pendleSwap: address(0),
            swapData: IPendleRouter.SwapData({ swapType: 0, extRouter: address(0), extCalldata: "", needScale: false })
        });

        IPendleRouter.ApproxParams memory approx = IPendleRouter.ApproxParams({
            guessMin: 0,
            guessMax: type(uint256).max,
            guessOffchain: 0,
            maxIteration: 256,
            eps: 1e14 // 0.01% precision
        });

        IPendleRouter.LimitOrderData memory limit = IPendleRouter.LimitOrderData({
            limitRouter: address(0),
            epsSkipMarket: 0,
            normalFills: "",
            flashFills: "",
            optData: ""
        });

        // minPtOut with slippage protection
        uint256 minPtOut = assets * (10000 - slippageBps) / 10000;

        (uint256 ptReceived,,) = IPendleRouter(ROUTER).swapExactTokenForPt(
            address(this),
            currentMarket,
            minPtOut,
            approx,
            input,
            limit
        );

        // Shares = PT received (1:1)
        shares = ptReceived;
        totalSupply += shares;
        balanceOf[receiver] += shares;

        emit Deposit(msg.sender, receiver, assets, shares);
    }

    /**
     * @notice Withdraw USDC by selling PT tokens.
     *         Before maturity: sell at discount (may receive less than deposited).
     *         At/after maturity: redeem at par (1 PT = 1 USDC).
     */
    function withdraw(uint256 assets, address receiver, address owner_) external nonReentrant returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        shares = convertToShares(assets);
        _redeemPT(shares, assets, receiver, owner_);
        emit Withdraw(msg.sender, receiver, assets, shares);
    }

    function redeem(uint256 shares, address receiver, address owner_) external nonReentrant returns (uint256 assets) {
        if (shares == 0) revert ZeroAmount();
        assets = convertToAssets(shares);
        _redeemPT(shares, assets, receiver, owner_);
        emit Withdraw(msg.sender, receiver, assets, shares);
    }

    function _redeemPT(uint256 ptAmount, uint256 minUSDC, address receiver, address owner_) internal {
        if (balanceOf[owner_] < ptAmount) revert InsufficientShares();
        balanceOf[owner_] -= ptAmount;
        totalSupply -= ptAmount;

        if (currentMarket == address(0)) revert NoMarketSet();

        bool expired = IPendleMarket(currentMarket).isExpired();

        if (expired) {
            // Redeem at par via redeemPyToToken
            IERC20(currentPT).approve(ROUTER, ptAmount);
            IPendleRouter.TokenOutput memory output = IPendleRouter.TokenOutput({
                tokenOut: USDC,
                minTokenOut: minUSDC * (10000 - slippageBps) / 10000,
                tokenRedeemSy: USDC,
                pendleSwap: address(0),
                swapData: IPendleRouter.SwapData({ swapType: 0, extRouter: address(0), extCalldata: "", needScale: false })
            });
            IPendleRouter(ROUTER).redeemPyToToken(receiver, currentYT, ptAmount, output);
        } else {
            // Sell PT at market price
            IERC20(currentPT).approve(ROUTER, ptAmount);
            IPendleRouter.TokenOutput memory output = IPendleRouter.TokenOutput({
                tokenOut: USDC,
                minTokenOut: minUSDC * (10000 - slippageBps) / 10000,
                tokenRedeemSy: USDC,
                pendleSwap: address(0),
                swapData: IPendleRouter.SwapData({ swapType: 0, extRouter: address(0), extCalldata: "", needScale: false })
            });
            IPendleRouter.LimitOrderData memory limit = IPendleRouter.LimitOrderData({
                limitRouter: address(0), epsSkipMarket: 0,
                normalFills: "", flashFills: "", optData: ""
            });
            IPendleRouter(ROUTER).swapExactPtForToken(receiver, currentMarket, ptAmount, output, limit);
        }
    }

    // ─── Pricing ────────────────────────────────────────────────────────────────

    /**
     * @notice Total USDC value of all PT held.
     *         Before maturity: PT price < 1 (discount to par).
     *         At maturity: PT price = 1 (par).
     */
    function totalAssets() public view returns (uint256) {
        if (totalSupply == 0 || currentPT == address(0)) return 0;
        uint256 ptBal = IERC20(currentPT).balanceOf(address(this));
        if (ptBal == 0) return 0;

        if (currentMarket != address(0) && IPendleMarket(currentMarket).isExpired()) {
            // After maturity: 1 PT = 1 USDC
            return ptBal; // PT has 6 decimals (same as USDC for USDC-backed PT)
        }
        // Before maturity: approximate via PT market price
        // PT price ≈ 1 - yield * timeToMaturity
        // For on-chain use, we return par value as conservative estimate
        // (actual price is slightly less due to discount)
        return ptBal; // Conservative: treat as 1:1 with USDC
    }

    function convertToAssets(uint256 shares) public view returns (uint256) {
        if (totalSupply == 0) return shares;
        return (shares * totalAssets()) / totalSupply;
    }

    function convertToShares(uint256 assets) public view returns (uint256) {
        uint256 ta = totalAssets();
        if (ta == 0 || totalSupply == 0) return assets;
        return (assets * totalSupply) / ta;
    }

    function previewDeposit(uint256 assets) external view returns (uint256) { return convertToShares(assets); }
    function previewWithdraw(uint256 assets) external view returns (uint256) { return convertToShares(assets); }

    // ─── Admin ───────────────────────────────────────────────────────────────────

    /**
     * @notice Rotate to a new Pendle market (e.g., when current market expires).
     *         Only call after all PT from old market have been redeemed.
     */
    function setMarket(address market_) external onlyOwner {
        require(totalSupply == 0 || IPendleMarket(currentMarket).isExpired(), "Redeem first");
        address old = currentMarket;
        _setMarket(market_);
        emit MarketRotated(old, market_);
    }

    function setSlippage(uint256 bps) external onlyOwner {
        require(bps <= 500);
        slippageBps = bps;
    }

    function transferOwnership(address newOwner) external onlyOwner {
        require(newOwner != address(0));
        owner = newOwner;
    }

    function rescueToken(address token, address to, uint256 amount) external onlyOwner {
        IERC20(token).transfer(to, amount);
    }

    function _setMarket(address market_) internal {
        currentMarket = market_;
        if (market_ != address(0)) {
            (address sy, address pt, address yt) = IPendleMarket(market_).readTokens();
            currentSY = sy;
            currentPT = pt;
            currentYT = yt;
            IERC20(USDC).approve(ROUTER, type(uint256).max);
            IERC20(pt).approve(ROUTER, type(uint256).max);
        }
    }
}
