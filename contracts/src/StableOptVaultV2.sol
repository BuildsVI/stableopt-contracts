// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../interfaces/IProtocols.sol";

interface IERC4626 {
    function deposit(uint256 assets, address receiver) external returns (uint256 shares);
    function withdraw(uint256 assets, address receiver, address owner) external returns (uint256 shares);
    function redeem(uint256 shares, address receiver, address owner) external returns (uint256 assets);
    function balanceOf(address account) external view returns (uint256);
    function convertToAssets(uint256 shares) external view returns (uint256);
    function asset() external view returns (address);
}

contract StableOptVaultV2 {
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
    event ProtocolConfigured(uint8 indexed protocolId, address protocolAddress, uint8 interfaceType);
    event EmergencyPause(bool paused);
    event EmergencyWithdrawAll(uint256 totalRecovered);

    uint8 public constant INTERFACE_AAVE = 0;
    uint8 public constant INTERFACE_COMPOUND = 1;
    uint8 public constant INTERFACE_MORPHO = 2;
    uint8 public constant INTERFACE_ERC4626 = 3;

    address public usdc;

    struct ProtocolConfig {
        address target;
        uint8 interfaceType;
        bool approved;
    }

    mapping(uint8 => ProtocolConfig) public protocols;
    mapping(uint8 => uint256) public protocolAllocations;
    mapping(uint8 => uint256) public protocolShares; // track ERC4626 shares received

    string public constant name = "StableOpt USDC Vault V2";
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

    function configureProtocol(uint8 protocolId, address protocolAddr, uint8 interfaceType) external onlyOwner {
        if (protocolAddr == address(0)) revert InvalidAddress();
        protocols[protocolId] = ProtocolConfig(protocolAddr, interfaceType, true);
        IERC20(usdc).approve(protocolAddr, type(uint256).max);
        emit ProtocolConfigured(protocolId, protocolAddr, interfaceType);
    }

    // Keep backward compatible configureProtocol for existing protocols
    function configureProtocol(uint8 protocolId, address protocolAddr) external onlyOwner {
        if (protocolAddr == address(0)) revert InvalidAddress();
        // Default: guess interface from existing IDs
        uint8 iface = INTERFACE_ERC4626;
        if (protocolId == 1) iface = INTERFACE_AAVE;
        else if (protocolId == 2) iface = INTERFACE_COMPOUND;
        else if (protocolId == 3) iface = INTERFACE_MORPHO;
        protocols[protocolId] = ProtocolConfig(protocolAddr, iface, true);
        IERC20(usdc).approve(protocolAddr, type(uint256).max);
        emit ProtocolConfigured(protocolId, protocolAddr, iface);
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
        ProtocolConfig memory p = protocols[protocolId];
        if (!p.approved) revert ProtocolNotApproved();
        uint256 t = totalAssets();
        if (t > 0 && ((protocolAllocations[protocolId] + amount) * 10000) / t > maxExposureBps) revert ExceedsMaxExposure();
        uint256 buf = IERC20(usdc).balanceOf(address(this));
        // Guard against underflow: buf - amount panics if amount > buf (Panic 0x11).
        if (amount > buf || buf - amount < (t * liquidityBufferBps) / 10000) revert ViolatesBuffer();
        _depositTo(protocolId, amount);
        protocolAllocations[protocolId] += amount;
        lastRebalanceTime = block.timestamp;
        emit Rebalance(protocolId, amount, true);
    }

    function withdrawFromProtocol(uint8 protocolId, uint256 amount) external onlyEngine nonReentrant whenNotPaused {
        if (amount == 0) revert ZeroAmount();
        ProtocolConfig memory p = protocols[protocolId];
        if (!p.approved) revert ProtocolNotApproved();
        if (amount > protocolAllocations[protocolId]) revert InsufficientBalance();
        _withdrawFrom(protocolId, amount);
        protocolAllocations[protocolId] -= amount;
        lastRebalanceTime = block.timestamp;
        emit Rebalance(protocolId, amount, false);
    }

    function _depositTo(uint8 pid, uint256 amt) internal {
        ProtocolConfig memory p = protocols[pid];
        require(p.target != address(0), "Not configured");

        if (p.interfaceType == INTERFACE_AAVE) {
            IAaveV3Pool(p.target).supply(usdc, amt, address(this), 0);
        } else if (p.interfaceType == INTERFACE_COMPOUND) {
            require(IMoonwellMToken(p.target).mint(amt) == 0, "Mint failed");
        } else if (p.interfaceType == INTERFACE_MORPHO) {
            require(morphoConfigured, "Morpho not set");
            IMorphoBlue(p.target).supply(morphoMarketParams, amt, 0, address(this), "");
        } else if (p.interfaceType == INTERFACE_ERC4626) {
            uint256 sharesReceived = IERC4626(p.target).deposit(amt, address(this));
            protocolShares[pid] += sharesReceived;
        }
    }

    function _withdrawFrom(uint8 pid, uint256 amt) internal {
        ProtocolConfig memory p = protocols[pid];
        require(p.target != address(0), "Not configured");

        if (p.interfaceType == INTERFACE_AAVE) {
            IAaveV3Pool(p.target).withdraw(usdc, amt, address(this));
        } else if (p.interfaceType == INTERFACE_COMPOUND) {
            require(IMoonwellMToken(p.target).redeemUnderlying(amt) == 0, "Redeem failed");
        } else if (p.interfaceType == INTERFACE_MORPHO) {
            require(morphoConfigured, "Morpho not set");
            IMorphoBlue(p.target).withdraw(morphoMarketParams, amt, 0, address(this), address(this));
        } else if (p.interfaceType == INTERFACE_ERC4626) {
            IERC4626(p.target).withdraw(amt, address(this), address(this));
            // Update shares tracking
            protocolShares[pid] = IERC4626(p.target).balanceOf(address(this));
        }
    }

    function _withdrawFromProtocols(uint256 deficit) internal {
        uint256 r = deficit;
        for (uint8 i = 1; i <= 10; i++) {
            if (r == 0) break;
            if (protocolAllocations[i] > 0 && protocols[i].approved) {
                uint256 w = r < protocolAllocations[i] ? r : protocolAllocations[i];
                _withdrawFrom(i, w);
                protocolAllocations[i] -= w;
                r -= w;
            }
        }
    }

    function setGuardrails(uint256 me, uint256 lb) external onlyOwner {
        require(me >= 2000 && me <= 8000);
        require(lb >= 200 && lb <= 2000);
        maxExposureBps = me;
        liquidityBufferBps = lb;
    }

    function setEngine(address e) external onlyOwner { if (e == address(0)) revert InvalidAddress(); engine = e; }
    function emergencyPause(bool p) external onlyOwner { paused = p; emit EmergencyPause(p); }
    function transferOwnership(address n) external onlyOwner { if (n == address(0)) revert InvalidAddress(); owner = n; }
    function configureMorphoMarket(address lt, address ct, address o, address irm, uint256 lltv) external onlyOwner {
        morphoMarketParams = IMorphoBlue.MarketParams(lt, ct, o, irm, lltv);
        morphoConfigured = true;
    }

    function emergencyWithdrawAll() external onlyOwner {
        uint256 tr = 0;
        for (uint8 i = 1; i <= 10; i++) {
            if (protocolAllocations[i] > 0 && protocols[i].approved) {
                _withdrawFrom(i, protocolAllocations[i]);
                tr += protocolAllocations[i];
                protocolAllocations[i] = 0;
            }
        }
        emit EmergencyWithdrawAll(tr);
    }

    function totalAssets() public view returns (uint256) {
        uint256 total = IERC20(usdc).balanceOf(address(this));
        for (uint8 i = 1; i <= 10; i++) {
            total += protocolAllocations[i];
        }
        return total;
    }

    function bufferBalance() public view returns (uint256) { return IERC20(usdc).balanceOf(address(this)); }
    function sharePrice() public view returns (uint256) { if (totalSupply == 0) return 1e6; return (totalAssets() * 1e6) / totalSupply; }
    function approvedProtocols(uint8 pid) public view returns (bool) { return protocols[pid].approved; }
    function protocolAddresses(uint8 pid) public view returns (address) { return protocols[pid].target; }
    function previewDeposit(uint256 a) external view returns (uint256) { return _convertToShares(a); }
    function previewWithdraw(uint256 s) external view returns (uint256) { return _convertToAssets(s); }
    function _convertToShares(uint256 a) internal view returns (uint256) { if (totalSupply == 0) return a; return (a * totalSupply) / totalAssets(); }
    function _convertToAssets(uint256 s) internal view returns (uint256) { if (totalSupply == 0) return s; return (s * totalAssets()) / totalSupply; }
}
