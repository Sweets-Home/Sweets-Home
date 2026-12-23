export function verify(input: {
  maker: string;
  adjustments: Array<{ line: string; id: string; journal: string; maker: string; balance: number; delta: number }>;
  recipients: string[];
  notices: string[];
  trust: { orders: number; points: number; count: number; sum: number; recommended: boolean };
  client?: { available: boolean };
}): void;
