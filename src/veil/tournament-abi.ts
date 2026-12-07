/** TournamentEscrow ABI (subset used by the game). Generated from contracts/tournament with `forge inspect TournamentEscrow abi`. */
export const TOURNEY_ABI = [
  {
    type: "function",
    name: "bonusClaimed",
    inputs: [
      {
        name: "",
        type: "uint256",
      },
      {
        name: "",
        type: "address",
      },
    ],
    outputs: [
      {
        name: "",
        type: "bool",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "bzb",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "address",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "cancel",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "cancelWithSignature",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
      {
        name: "signature",
        type: "bytes",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "cardContract",
    inputs: [
      {
        name: "",
        type: "address",
      },
    ],
    outputs: [
      {
        name: "",
        type: "bool",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "claim",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "claimHost",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "claimJoinerBonus",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "createTournament",
    inputs: [
      {
        name: "cfg",
        type: "tuple",
        components: [
          {
            name: "token",
            type: "address",
          },
          {
            name: "buyIn",
            type: "uint128",
          },
          {
            name: "guaranteed",
            type: "uint128",
          },
          {
            name: "maxPlayers",
            type: "uint16",
          },
          {
            name: "minPlayers",
            type: "uint16",
          },
          {
            name: "buyInsToPool",
            type: "bool",
          },
          {
            name: "startTime",
            type: "uint64",
          },
          {
            name: "playWindow",
            type: "uint64",
          },
          {
            name: "splitBps",
            type: "uint16[]",
          },
        ],
      },
      {
        name: "cards",
        type: "tuple[]",
        components: [
          {
            name: "nft",
            type: "address",
          },
          {
            name: "id",
            type: "uint256",
          },
          {
            name: "amount",
            type: "uint256",
          },
          {
            name: "place",
            type: "uint8",
          },
        ],
      },
      {
        name: "bonuses",
        type: "tuple[]",
        components: [
          {
            name: "nft",
            type: "address",
          },
          {
            name: "id",
            type: "uint256",
          },
          {
            name: "amountEach",
            type: "uint256",
          },
        ],
      },
    ],
    outputs: [
      {
        name: "id",
        type: "uint256",
      },
    ],
    stateMutability: "payable",
  },
  {
    type: "function",
    name: "creationPaused",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "bool",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "feeBps",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint16",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "finalize",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
      {
        name: "winners",
        type: "address[]",
      },
      {
        name: "signature",
        type: "bytes",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "finalizeAndClaim",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
      {
        name: "winners",
        type: "address[]",
      },
      {
        name: "signature",
        type: "bytes",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "getTournament",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
    ],
    outputs: [
      {
        name: "t",
        type: "tuple",
        components: [
          {
            name: "creator",
            type: "address",
          },
          {
            name: "token",
            type: "address",
          },
          {
            name: "buyIn",
            type: "uint128",
          },
          {
            name: "guaranteed",
            type: "uint128",
          },
          {
            name: "pool",
            type: "uint128",
          },
          {
            name: "hostTake",
            type: "uint128",
          },
          {
            name: "maxPlayers",
            type: "uint16",
          },
          {
            name: "minPlayers",
            type: "uint16",
          },
          {
            name: "joined",
            type: "uint16",
          },
          {
            name: "buyInsToPool",
            type: "bool",
          },
          {
            name: "hostClaimed",
            type: "bool",
          },
          {
            name: "status",
            type: "uint8",
          },
          {
            name: "startTime",
            type: "uint64",
          },
          {
            name: "playWindow",
            type: "uint64",
          },
        ],
      },
      {
        name: "split",
        type: "uint16[]",
      },
      {
        name: "cards",
        type: "tuple[]",
        components: [
          {
            name: "nft",
            type: "address",
          },
          {
            name: "id",
            type: "uint256",
          },
          {
            name: "amount",
            type: "uint256",
          },
          {
            name: "place",
            type: "uint8",
          },
        ],
      },
      {
        name: "bonuses",
        type: "tuple[]",
        components: [
          {
            name: "nft",
            type: "address",
          },
          {
            name: "id",
            type: "uint256",
          },
          {
            name: "amountEach",
            type: "uint256",
          },
        ],
      },
      {
        name: "winners",
        type: "address[]",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "isEntrant",
    inputs: [
      {
        name: "",
        type: "uint256",
      },
      {
        name: "",
        type: "address",
      },
    ],
    outputs: [
      {
        name: "",
        type: "bool",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "isRefundable",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
    ],
    outputs: [
      {
        name: "",
        type: "bool",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "join",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
    ],
    outputs: [],
    stateMutability: "payable",
  },
  {
    type: "function",
    name: "nextId",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "placeClaimed",
    inputs: [
      {
        name: "",
        type: "uint256",
      },
      {
        name: "",
        type: "uint256",
      },
    ],
    outputs: [
      {
        name: "",
        type: "bool",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "reclaim",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "refund",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
    ],
    outputs: [],
    stateMutability: "nonpayable",
  },
  {
    type: "function",
    name: "refunded",
    inputs: [
      {
        name: "",
        type: "uint256",
      },
      {
        name: "",
        type: "address",
      },
    ],
    outputs: [
      {
        name: "",
        type: "bool",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "resultDigest",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
      {
        name: "winners",
        type: "address[]",
      },
    ],
    outputs: [
      {
        name: "",
        type: "bytes32",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "resultsSigner",
    inputs: [],
    outputs: [
      {
        name: "",
        type: "address",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "function",
    name: "shareOf",
    inputs: [
      {
        name: "id",
        type: "uint256",
      },
      {
        name: "place",
        type: "uint256",
      },
    ],
    outputs: [
      {
        name: "",
        type: "uint256",
      },
    ],
    stateMutability: "view",
  },
  {
    type: "event",
    name: "Finalized",
    inputs: [
      {
        name: "id",
        type: "uint256",
        indexed: true,
      },
      {
        name: "winners",
        type: "address[]",
        indexed: false,
      },
      {
        name: "pool",
        type: "uint256",
        indexed: false,
      },
      {
        name: "hostTake",
        type: "uint256",
        indexed: false,
      },
      {
        name: "fee",
        type: "uint256",
        indexed: false,
      },
    ],
    anonymous: false,
  },
  {
    type: "event",
    name: "Joined",
    inputs: [
      {
        name: "id",
        type: "uint256",
        indexed: true,
      },
      {
        name: "player",
        type: "address",
        indexed: true,
      },
      {
        name: "paid",
        type: "uint256",
        indexed: false,
      },
    ],
    anonymous: false,
  },
  {
    type: "event",
    name: "TournamentCreated",
    inputs: [
      {
        name: "id",
        type: "uint256",
        indexed: true,
      },
      {
        name: "creator",
        type: "address",
        indexed: true,
      },
      {
        name: "token",
        type: "address",
        indexed: false,
      },
      {
        name: "buyIn",
        type: "uint256",
        indexed: false,
      },
      {
        name: "guaranteed",
        type: "uint256",
        indexed: false,
      },
      {
        name: "maxPlayers",
        type: "uint16",
        indexed: false,
      },
    ],
    anonymous: false,
  },
  {
    type: "error",
    name: "AlreadyDone",
    inputs: [],
  },
  {
    type: "error",
    name: "AlreadyJoined",
    inputs: [],
  },
  {
    type: "error",
    name: "BadConfig",
    inputs: [],
  },
  {
    type: "error",
    name: "BadResult",
    inputs: [],
  },
  {
    type: "error",
    name: "BadSignature",
    inputs: [],
  },
  {
    type: "error",
    name: "BadToken",
    inputs: [],
  },
  {
    type: "error",
    name: "BadValue",
    inputs: [],
  },
  {
    type: "error",
    name: "CardsRejected",
    inputs: [],
  },
  {
    type: "error",
    name: "Full",
    inputs: [],
  },
  {
    type: "error",
    name: "InvalidShortString",
    inputs: [],
  },
  {
    type: "error",
    name: "JoinClosed",
    inputs: [],
  },
  {
    type: "error",
    name: "NotCreator",
    inputs: [],
  },
  {
    type: "error",
    name: "NotEntrant",
    inputs: [],
  },
  {
    type: "error",
    name: "NotOpen",
    inputs: [],
  },
  {
    type: "error",
    name: "NotRefundable",
    inputs: [],
  },
  {
    type: "error",
    name: "NothingToClaim",
    inputs: [],
  },
  {
    type: "error",
    name: "OwnableInvalidOwner",
    inputs: [
      {
        name: "owner",
        type: "address",
      },
    ],
  },
  {
    type: "error",
    name: "OwnableUnauthorizedAccount",
    inputs: [
      {
        name: "account",
        type: "address",
      },
    ],
  },
  {
    type: "error",
    name: "Paused",
    inputs: [],
  },
  {
    type: "error",
    name: "ReentrancyGuardReentrantCall",
    inputs: [],
  },
  {
    type: "error",
    name: "SafeERC20FailedOperation",
    inputs: [
      {
        name: "token",
        type: "address",
      },
    ],
  },
  {
    type: "error",
    name: "StringTooLong",
    inputs: [
      {
        name: "str",
        type: "string",
      },
    ],
  },
  {
    type: "error",
    name: "TransferFailed",
    inputs: [],
  },
] as const;
