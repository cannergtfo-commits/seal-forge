// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

contract MockBzB is ERC20 {
    constructor() ERC20("Blazar", "BzB") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// @dev Skims 1% on every transfer; the escrow must refuse it.
contract FeeToken is ERC20 {
    constructor() ERC20("Fee", "FEE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0xdead), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}

interface IEscrowLike {
    function claim(uint256 id) external;
    function join(uint256 id) external payable;
    function refund(uint256 id) external;
}

/// @dev A winner contract that tries to re-enter claim() when paid in POL.
contract Reenterer {
    IEscrowLike public escrow;
    uint256 public target;
    bool public tried;

    constructor(IEscrowLike escrow_) {
        escrow = escrow_;
    }

    function joinT(uint256 id) external payable {
        target = id;
        escrow.join{value: msg.value}(id);
    }

    function claimT(uint256 id) external {
        escrow.claim(id);
    }

    function refundT(uint256 id) external {
        escrow.refund(id);
    }

    receive() external payable {
        if (!tried) {
            tried = true;
            escrow.claim(target); // must revert (nonReentrant), which fails the whole payout
        }
    }
}

/// @dev A winner whose ERC-1155 receive hook tries to re-enter the escrow (claim, cancel, refund).
contract CardReenterer {
    address public escrow;
    uint256 public target;
    uint8 public mode; // 0 accept, 1 re-enter claim, 2 revert outright
    bool public reentered;

    constructor(address escrow_) {
        escrow = escrow_;
    }

    function setMode(uint8 m) external {
        mode = m;
    }

    function joinT(uint256 id) external payable {
        target = id;
        IEscrowLike(escrow).join{value: msg.value}(id);
    }

    function claimT(uint256 id) external {
        IEscrowLike(escrow).claim(id);
    }

    receive() external payable {}

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external returns (bytes4) {
        if (mode == 2) revert("no cards");
        if (mode == 1 && !reentered) {
            reentered = true;
            IEscrowLike(escrow).claim(target); // must hit the reentrancy guard
        }
        return this.onERC1155Received.selector;
    }
}
