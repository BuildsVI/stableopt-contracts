// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../interfaces/IProtocols.sol";

contract StableOptVault {
    error ZeroAmount();
    error InsufficientBalance();
    error InsufficientLiquidity();
    error Paused();
    error OnlyOwner();
    error OnlyEngine();
    error ProtocolNotApproved();
    error ExceedsMaxExposure();
    error ViolatesBuffer();
    error CooldownNotMet();
    error ReentrancyGuard();
    error WeightsMismatch();
    error InvalidAddress();

    event Deposit(address indexed user, uint256 assets, uint256 shares);
    event Withdraw(address indexed user, uint256 assets, uint256 shares);
    event Rebalance(uint8 indexed protocolId, uint256 amount, bool isDeposit);
    event EmergencyPause(bool paused);
    event EmergencyWithdrawAll(uint256 totalRecovered);
    event ProtocolConfigured(uint8 indexed protocolId, address protocolAddress);

    uint8 public constant PROTOCOL_AAVE_V3 = 1;
    uint8 public constant PROTOCOL_MOONWELL = 2;
    uint8 public constant PROTOCOL_MORPHO = 3;

    address public usdc;
    mapping(uint8 => address) public protocolAddresses;

    string public constant name = "StableOpt USDC Vault";
    string public constant symbol = "soUSDC";
    uint8 public constant decimals = 6;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;

    address public owner;
    address public engine;
    uint256 public maxExposureBps = 5000;
    uint256 public liquidityBufferBps = 500;
    uint256 public rebalanceCooldown = 5 minutes;
    uint256 public lastRebalanceTime;
    bool public paused;
    mapping(uint8 => bool) public approvedProtocols;
    mapping(uint8 => uint256) public protocolAllocations;
    uint256 public totalDeposited;
    IMorphoBlue.MarketParams public morphoMarketParams;
    bool public morphoConfigured;
    uint256 private _locked = 1;

    modifier onlyOwner() { if (msg.sender != owner) revert OnlyOwner(); _; }
    modifier onlyEngine() { if (msg.sender != engine) revert OnlyEngine(); _; }
    modifier nonReentrant() { if (_locked == 2) revert ReentrancyGuard(); _locked = 2; _; _locked = 1; }
    modifier whenNotPaused() { if (paused) revert Paused(); _; }

    constructor(address _engine, address _usdc) {
        if (_engine == address(0) || _usdc == address(0)) revert InvalidAddress();
        owner = msg.sender;
        engine = _engine;
        usdc = _usdc;
    }

    function configureProtocol(uint8 protocolId, address protocolAddr) external onlyOwner {
        if (protocolAddr == address(0)) revert InvalidAddress();
        protocolAddresses[protocolId] = protocolAddr;
        approvedProtocols[protocolId] = true;
        IERC20(usdc).approve(protocolAddr, type(uint256).max);
        emit ProtocolConfigured(protocolId, protocolAddr);
    }

    function deposit(uint256 assets) external nonReentrant whenNotPaused returns (uint256 shares) {
        if (assets == 0) revert ZeroAmount();
        shares = _convertToShares(assets);
        if (shares == 0) revert ZeroAmount();
        IERC20(usdc).transferFrom(msg.sender, address(this), assets);
        totalSupply += shares;
        balanceOf[msg.sender] += shares;
        totalDeposited += assets;
        emit Deposit(msg.sender, assets, shares);
    }

    function withdraw(uint256 shares) external nonReentrant returns (uint256 assets) {
        if (shares == 0) revert ZeroAmount();
        if (balanceOf[msg.sender] < shares) revert InsufficientBalance();
        assets = _convertToAssets(shares);
        if (assets == 0) revert ZeroAmount();
        uint256 available = IERC20(usdc).balanceOf(address(this));
        if (available < assets) {
            _withdrawFromProtocols(assets - available);
            available = IERC20(usdc).balanceOf(address(this));
            if (available < assets) revert InsufficientLiquidity();
        }
        totalSupply -= shares;
        balanceOf[msg.sender] -= shares;
        IERC20(usdc).transfer(msg.sender, assets);
        emit Withdraw(msg.sender, assets, shares);
    }

    function depositToProtocol(uint8 protocolId, uint256 amount) external onlyEngine nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        if (!approvedProtocols[protocolId]) revert ProtocolNotApproved();
        uint256 t = totalAssets();
        if (t > 0 && ((protocolAllocations[protocolId] + amount) * 10000) / t > maxExposureBps) revert ExceedsMaxExposure();
        uint256 buf = IERC20(usdc).balanceOf(address(this));
        if (buf - amount < (t * liquidityBufferBps) / 10000) revert ViolatesBuffer();
        _depositTo(protocolId, amount);
        protocolAllocations[protocolId] += amount;
        lastRebalanceTime = block.timestamp;
        emit Rebalance(protocolId, amount, true);
    }

    function withdrawFromProtocol(uint8 protocolId, uint256 amount) external onlyEngine nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        if (!approvedProtocols[protocolId]) revert ProtocolNotApproved();
        if (amount > protocolAllocations[protocolId]) revert InsufficientBalance();
        _withdrawFrom(protocolId, amount);
        protocolAllocations[protocolId] -= amount;
        lastRebalanceTime = block.timestamp;
        emit Rebalance(protocolId, amount, false);
    }

    function batchRebalance(uint8[] calldata pIds, uint256[] calldata amts, bool[] calldata isDeps) external onlyEngine nonReentrant whenNotPaused {
        if (pIds.length != amts.length || amts.length != isDeps.length) revert WeightsMismatch();
        if (block.timestamp < lastRebalanceTime + rebalanceCooldown) revert CooldownNotMet();
        for (uint256 i = 0; i < pIds.length; i++) {
            if (!isDeps[i] && amts[i] > 0) { if (!approvedProtocols[pIds[i]]) revert ProtocolNotApproved(); _withdrawFrom(pIds[i], amts[i]); protocolAllocations[pIds[i]] -= amts[i]; emit Rebalance(pIds[i], amts[i], false); }
        }
        uint256 t = totalAssets();
        for (uint256 i = 0; i < pIds.length; i++) {
            if (isDeps[i] && amts[i] > 0) { if (!approvedProtocols[pIds[i]]) revert ProtocolNotApproved(); if (t > 0 && ((protocolAllocations[pIds[i]] + amts[i]) * 10000) / t > maxExposureBps) revert ExceedsMaxExposure(); _depositTo(pIds[i], amts[i]); protocolAllocations[pIds[i]] += amts[i]; emit Rebalance(pIds[i], amts[i], true); }
        }
        uint256 buf = IERC20(usdc).balanceOf(address(this));
        if (buf < (totalAssets() * liquidityBufferBps) / 10000) revert ViolatesBuffer();
        lastRebalanceTime = block.timestamp;
    }

    function _depositTo(uint8 pid, uint256 amt) internal {
        address p = protocolAddresses[pid];
        require(p != address(0), "Not configured");
        if (pid == PROTOCOL_AAVE_V3) IAaveV3Pool(p).supply(usdc, amt, address(this), 0);
        else if (pid == PROTOCOL_MOONWELL) require(IMoonwellMToken(p).mint(amt) == 0, "Mint failed");
        else if (pid == PROTOCOL_MORPHO) { require(morphoConfigured, "Morpho not set"); IMorphoBlue(p).supply(morphoMarketParams, amt, 0, address(this), ""); }
    }

    function _withdrawFrom(uint8 pid, uint256 amt) internal {
        address p = protocolAddresses[pid];
        require(p != address(0), "Not configured");
        if (pid == PROTOCOL_AAVE_V3) IAaveV3Pool(p).withdraw(usdc, amt, address(this));
        else if (pid == PROTOCOL_MOONWELL) require(IMoonwellMToken(p).redeemUnderlying(amt) == 0, "Redeem failed");
        else if (pid == PROTOCOL_MORPHO) { require(morphoConfigured, "Morpho not set"); IMorphoBlue(p).withdraw(morphoMarketParams, amt, 0, address(this), address(this)); }
    }

    function _withdrawFromProtocols(uint256 deficit) internal {
        uint256 r = deficit;
        if (r > 0 && protocolAllocations[PROTOCOL_AAVE_V3] > 0) { uint256 w = r < protocolAllocations[PROTOCOL_AAVE_V3] ? r : protocolAllocations[PROTOCOL_AAVE_V3]; _withdrawFrom(PROTOCOL_AAVE_V3, w); protocolAllocations[PROTOCOL_AAVE_V3] -= w; r -= w; }
        if (r > 0 && protocolAllocations[PROTOCOL_MOONWELL] > 0) { uint256 w = r < protocolAllocations[PROTOCOL_MOONWELL] ? r : protocolAllocations[PROTOCOL_MOONWELL]; _withdrawFrom(PROTOCOL_MOONWELL, w); protocolAllocations[PROTOCOL_MOONWELL] -= w; r -= w; }
        if (r > 0 && protocolAllocations[PROTOCOL_MORPHO] > 0 && morphoConfigured) { uint256 w = r < protocolAllocations[PROTOCOL_MORPHO] ? r : protocolAllocations[PROTOCOL_MORPHO]; _withdrawFrom(PROTOCOL_MORPHO, w); protocolAllocations[PROTOCOL_MORPHO] -= w; r -= w; }
    }

    function setGuardrails(uint256 me, uint256 lb) external onlyOwner { require(me >= 2000 && me <= 8000); require(lb >= 200 && lb <= 2000); maxExposureBps = me; liquidityBufferBps = lb; }
    function setEngine(address e) external onlyOwner { if (e == address(0)) revert InvalidAddress(); engine = e; }
    function emergencyPause(bool p) external onlyOwner { paused = p; emit EmergencyPause(p); }
    function transferOwnership(address n) external onlyOwner { if (n == address(0)) revert InvalidAddress(); owner = n; }
    function configureMorphoMarket(address lt, address ct, address o, address irm, uint256 lltv) external onlyOwner { morphoMarketParams = IMorphoBlue.MarketParams(lt, ct, o, irm, lltv); morphoConfigured = true; }
    function emergencyWithdrawAll() external onlyOwner {
        uint256 tr = 0;
        if (protocolAllocations[PROTOCOL_AAVE_V3] > 0 && protocolAddresses[PROTOCOL_AAVE_V3] != address(0)) { _withdrawFrom(PROTOCOL_AAVE_V3, protocolAllocations[PROTOCOL_AAVE_V3]); tr += protocolAllocations[PROTOCOL_AAVE_V3]; protocolAllocations[PROTOCOL_AAVE_V3] = 0; }
        if (protocolAllocations[PROTOCOL_MOONWELL] > 0 && protocolAddresses[PROTOCOL_MOONWELL] != address(0)) { _withdrawFrom(PROTOCOL_MOONWELL, protocolAllocations[PROTOCOL_MOONWELL]); tr += protocolAllocations[PROTOCOL_MOONWELL]; protocolAllocations[PROTOCOL_MOONWELL] = 0; }
        if (protocolAllocations[PROTOCOL_MORPHO] > 0 && protocolAddresses[PROTOCOL_MORPHO] != address(0) && morphoConfigured) { _withdrawFrom(PROTOCOL_MORPHO, protocolAllocations[PROTOCOL_MORPHO]); tr += protocolAllocations[PROTOCOL_MORPHO]; protocolAllocations[PROTOCOL_MORPHO] = 0; }
        emit EmergencyWithdrawAll(tr);
    }

    function totalAssets() public view returns (uint256) { return IERC20(usdc).balanceOf(address(this)) + protocolAllocations[PROTOCOL_AAVE_V3] + protocolAllocations[PROTOCOL_MOONWELL] + protocolAllocations[PROTOCOL_MORPHO]; }
    function bufferBalance() public view returns (uint256) { return IERC20(usdc).balanceOf(address(this)); }
    function sharePrice() public view returns (uint256) { if (totalSupply == 0) return 1e6; return (totalAssets() * 1e6) / totalSupply; }
    function getAllocations() external view returns (uint256, uint256, uint256, uint256) { return (IERC20(usdc).balanceOf(address(this)), protocolAllocations[PROTOCOL_AAVE_V3], protocolAllocations[PROTOCOL_MOONWELL], protocolAllocations[PROTOCOL_MORPHO]); }
    function previewDeposit(uint256 a) external view returns (uint256) { return _convertToShares(a); }
    function previewWithdraw(uint256 s) external view returns (uint256) { return _convertToAssets(s); }
    function _convertToShares(uint256 a) internal view returns (uint256) { if (totalSupply == 0) return a; return (a * totalSupply) / totalAssets(); }
    function _convertToAssets(uint256 s) internal view returns (uint256) { if (totalSupply == 0) return s; return (s * totalAssets()) / totalSupply; }
}
