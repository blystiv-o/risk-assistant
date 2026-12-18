import { createHash } from 'node:crypto';
import { decode, encode } from 'gpt-tokenizer/encoding/cl100k_base';
import type { NormalizedTicket } from './normalization';

const MAX_TOKENS = 600;
const OVERLAP_TOKENS = 75;

export type TextChunk = {
  type: 'summary' | 'description';
  index: number;
  content: string;
  contentHash: string;
};

export function createChunks(ticket: NormalizedTicket): TextChunk[] {
  const chunks: TextChunk[] = [createChunk('summary', 0, ticket.summary)];

  if (ticket.description) {
    const tokens = encode(ticket.description);
    let index = 0;
    for (let start = 0; start < tokens.length; start += MAX_TOKENS - OVERLAP_TOKENS) {
      const content = decode(tokens.slice(start, start + MAX_TOKENS)).trim();
      if (content) {
        chunks.push(createChunk('description', index, content));
        index += 1;
      }
      if (start + MAX_TOKENS >= tokens.length) {
        break;
      }
    }
  }

  return chunks;
}

function createChunk(
  type: TextChunk['type'],
  index: number,
  content: string,
): TextChunk {
  return {
    type,
    index,
    content,
    contentHash: createHash('sha256').update(content).digest('hex'),
  };
}
