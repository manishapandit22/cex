import { describe, expect, it } from 'vitest';
import { originOf } from './urls';

describe('originOf', () => {
  it('accepts the address as .env.example writes it, or as a bare origin', () => {
    expect(originOf('http://localhost:4000/api/v1', '/api/v1', '')).toBe('http://localhost:4000');
    expect(originOf('http://localhost:4000', '/api/v1', '')).toBe('http://localhost:4000');
    expect(originOf('ws://localhost:8080/ws', '/ws', 'x')).toBe('ws://localhost:8080');
    expect(originOf('ws://localhost:8080', '/ws', 'x')).toBe('ws://localhost:8080');
  });

  it('ignores trailing slashes and whitespace', () => {
    expect(originOf(' http://localhost:4000/api/v1/ ', '/api/v1', '')).toBe('http://localhost:4000');
    expect(originOf('https://api.example.com//', '/api/v1', '')).toBe('https://api.example.com');
  });

  it('falls back when nothing is set, and keeps a path that is not the one it strips', () => {
    expect(originOf(undefined, '/api/v1', '')).toBe('');
    expect(originOf('', '/ws', 'ws://localhost:8080')).toBe('ws://localhost:8080');
    expect(originOf('https://example.com/gateway', '/api/v1', '')).toBe('https://example.com/gateway'); // behind a path prefix
    expect(originOf('https://example.com/gateway/api/v1', '/api/v1', '')).toBe('https://example.com/gateway');
  });
});
