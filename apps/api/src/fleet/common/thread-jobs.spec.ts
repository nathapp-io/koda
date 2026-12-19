// Runtime import of the package is allowed in a spec (protocol.spec.ts pins the rule for production code only).
import * as pkg from '@nathapp/fleet-protocol';
import * as apiThreads from './thread-jobs';
import { FleetCommandType } from '../../common/enums';

describe('thread job kind (US-001)', () => {
  it('US-001: isThreadKind("THREAD") returns true', () => {
    expect(apiThreads.isThreadKind('THREAD')).toBe(true);
  });

  it('US-001: isThreadKind("RUN") returns false', () => {
    expect(apiThreads.isThreadKind('RUN')).toBe(false);
  });

  it('US-001: isThreadKind rejects a lowercase variant and a config kind', () => {
    expect(apiThreads.isThreadKind('thread')).toBe(false);
    expect(apiThreads.isThreadKind('CONFIG_EDIT')).toBe(false);
  });

  it('US-001: the package and the API mirror agree on the thread job kind', () => {
    expect(apiThreads.THREAD_JOB_KIND).toBe(pkg.THREAD_JOB_KIND);
    expect(pkg.isThreadKind('THREAD')).toBe(true);
    expect(pkg.isThreadKind('RUN')).toBe(false);
  });
});

describe('chat thread kinds (US-001)', () => {
  it('AC-1: the API mirror CHAT_THREAD_KINDS equals [REPO, PROJECT, WORKSPACE]', () => {
    expect(apiThreads.CHAT_THREAD_KINDS).toEqual(['REPO', 'PROJECT', 'WORKSPACE']);
  });

  it('AC-2: the package CHAT_THREAD_KINDS equals [REPO, PROJECT, WORKSPACE]', () => {
    expect(pkg.CHAT_THREAD_KINDS).toEqual(['REPO', 'PROJECT', 'WORKSPACE']);
  });

  it('US-001 AC1: the API CHAT_THREAD_KINDS deep-equals the package CHAT_THREAD_KINDS', () => {
    expect(apiThreads.CHAT_THREAD_KINDS).toEqual(pkg.CHAT_THREAD_KINDS);
  });
});

describe('thread command types (US-001)', () => {
  it('AC-7: the API THREAD_COMMAND_TYPES equals the package THREAD_COMMAND_TYPES', () => {
    expect(apiThreads.THREAD_COMMAND_TYPES).toEqual(pkg.THREAD_COMMAND_TYPES);
  });

  it('AC-7: both lists end with THREAD_STEER, after the five existing commands in protocol order', () => {
    const expected = ['THREAD_INPUT', 'THREAD_ANSWER', 'THREAD_STOP_TURN', 'THREAD_CLOSE', 'THREAD_PUBLISH', 'THREAD_STEER'];
    expect(pkg.THREAD_COMMAND_TYPES).toEqual(expected);
    expect(apiThreads.THREAD_COMMAND_TYPES).toEqual(expected);
    expect(pkg.THREAD_COMMAND_TYPES.at(-1)).toBe('THREAD_STEER');
    expect(apiThreads.THREAD_COMMAND_TYPES.at(-1)).toBe('THREAD_STEER');
  });

  it('US-001: FleetCommandType includes each of the six thread command types', () => {
    const values = Object.values(FleetCommandType);
    for (const type of apiThreads.THREAD_COMMAND_TYPES) {
      expect(values).toContain(type);
    }
    expect(values).toContain('THREAD_STEER');
  });
});

describe('thread stream constants (US-002)', () => {
  it('US-002 AC13: the API stream constants deep-equal the package constants', () => {
    const protocol = pkg as typeof pkg & {
      THREAD_STREAM: string;
      THREAD_STREAM_LIMITS: { lineMaxBytes: number; streamMaxBytes: number };
    };
    expect(apiThreads.THREAD_STREAM).toBe(protocol.THREAD_STREAM);
    expect(apiThreads.THREAD_STREAM_LIMITS).toEqual(protocol.THREAD_STREAM_LIMITS);
    expect(apiThreads.THREAD_STREAM_LIMITS).toEqual({ lineMaxBytes: 65_536, streamMaxBytes: 209_715_200 });
  });
});

describe('thread limits (US-001)', () => {
  it('US-001: the API THREAD_LIMITS deep-equals the package THREAD_LIMITS', () => {
    expect(apiThreads.THREAD_LIMITS).toEqual(pkg.THREAD_LIMITS);
  });

  it('US-001: the package THREAD_LIMITS holds the pinned protocol caps', () => {
    expect(pkg.THREAD_LIMITS).toEqual({ messageMaxBytes: 32768, maxNativeModels: 32, maxNativeCatalogModels: 256, maxAcpAgents: 8, maxArchivedThreadIds: 100, maxWorktrees: 100 });
  });
});

describe('thread web search backends (thread-web-tools US-001)', () => {
  it('AC-1: the API mirror deep-equals the fleet protocol backend list', () => {
    expect(apiThreads.THREAD_WEB_SEARCH_BACKENDS).toBeDefined();
    expect(pkg.THREAD_WEB_SEARCH_BACKENDS).toBeDefined();
    expect(apiThreads.THREAD_WEB_SEARCH_BACKENDS).toEqual(pkg.THREAD_WEB_SEARCH_BACKENDS);
  });

  it("AC-2: the API backend list equals ['tavily', 'brave', 'exa', 'searxng']", () => {
    expect(apiThreads.THREAD_WEB_SEARCH_BACKENDS).toEqual(['tavily', 'brave', 'exa', 'searxng']);
  });
});

describe('thread image limits (thread-images US-001)', () => {
  it('AC-1: the API THREAD_IMAGE_LIMITS deep-equals the fleet protocol limits', () => {
    expect(apiThreads.THREAD_IMAGE_LIMITS).toBeDefined();
    expect(pkg.THREAD_IMAGE_LIMITS).toBeDefined();
    expect(apiThreads.THREAD_IMAGE_LIMITS).toEqual(pkg.THREAD_IMAGE_LIMITS);
  });

  it('AC-2: the image limits match the pinned byte, count and MIME caps', () => {
    expect(apiThreads.THREAD_IMAGE_LIMITS).toEqual({
      maxImages: 10,
      maxImageBytes: 3_932_160,
      maxMessageBytes: 15_728_640,
      maxUnattachedPerUser: 20,
      mimeTypes: ['image/png', 'image/jpeg', 'image/gif', 'image/webp'],
    });
  });
});

describe('thread MCP composer limits (US-001)', () => {
  it('AC-1: the API catalog limits deep-equal the protocol limits', () => {
    expect(apiThreads.THREAD_MCP_CATALOG_LIMITS).toEqual(pkg.THREAD_MCP_CATALOG_LIMITS);
  });

  it('AC-2: the catalog limits match the pinned values', () => {
    expect(apiThreads.THREAD_MCP_CATALOG_LIMITS).toEqual({
      lineMaxBytes: 60_000, maxServers: 50, maxResources: 200, maxPrompts: 100,
      maxArguments: 16, nameMaxChars: 128, uriMaxChars: 1024, descriptionMaxChars: 300,
    });
  });

  it('AC-3: the API input expansion limits deep-equal the protocol limits', () => {
    expect(apiThreads.THREAD_INPUT_EXPANDED_LIMITS).toEqual(pkg.THREAD_INPUT_EXPANDED_LIMITS);
  });

  it('AC-4: input expansion limits match the pinned values', () => {
    expect(apiThreads.THREAD_INPUT_EXPANDED_LIMITS).toEqual({ maxMentions: 50, refMaxChars: 1200, noteMaxChars: 300 });
  });
});

describe('thread PR limits (thread-publish-pr US-001 AC-15)', () => {
  it('AC-15: exports and mirrors the pinned THREAD_PR_LIMITS', () => {
    const expected = { maxBodyChars: 4000, maxUrlChars: 512, maxDetailChars: 500, maxNumber: 2_147_483_647 };
    expect(pkg.THREAD_PR_LIMITS).toEqual(expected);
    expect(apiThreads.THREAD_PR_LIMITS).toEqual(expected);
  });
});

describe('project code limits (US-001 AC1)', () => {
  it('US-001 AC1: the API PROJECT_CODE_LIMITS deep-equals the package PROJECT_CODE_LIMITS', () => {
    expect(apiThreads.PROJECT_CODE_LIMITS).toEqual(pkg.PROJECT_CODE_LIMITS);
  });

  it('US-001 AC1: the shared limits are { maxRepos: 10, maxUnavailable: 50 }', () => {
    expect(apiThreads.PROJECT_CODE_LIMITS).toEqual({ maxRepos: 10, maxUnavailable: 50 });
    expect(pkg.PROJECT_CODE_LIMITS).toEqual({ maxRepos: 10, maxUnavailable: 50 });
  });
});

describe('MODEL_ID_RE (US-001)', () => {
  it.each([['deepseek-v3'], ['gpt-4o'], ['anthropic/claude-3.5@beta:v1'], ['a'], ['a'.repeat(128)]])('accepts the model id %s', (id) => {
    expect(apiThreads.MODEL_ID_RE.test(id)).toBe(true);
  });

  it.each([['bad model'], ['-leading-dash'], ['a'.repeat(129)], [''], ['models;rm']])('rejects the model id %s', (id) => {
    expect(apiThreads.MODEL_ID_RE.test(id)).toBe(false);
  });
});

describe('ACP offer rules (thread-agents-modes US-001)', () => {
  it('pins ACP_MODEL_ID_RE to the package and admits the bracketed ids nax names ACP models with', () => {
    expect(apiThreads.ACP_MODEL_ID_RE.source).toBe(pkg.ACP_MODEL_ID_RE.source);
    expect(apiThreads.ACP_MODEL_ID_RE.flags).toBe(pkg.ACP_MODEL_ID_RE.flags);
    expect(apiThreads.ACP_MODEL_ID_RE.test('gpt-5.5[context=272k,reasoning=medium]')).toBe(true);
    expect(apiThreads.ACP_MODEL_ID_RE.test('a,b=c[d]')).toBe(true);
    expect(apiThreads.ACP_MODEL_ID_RE.test('bad model!')).toBe(false);
    expect(apiThreads.ACP_MODEL_ID_RE.test('a'.repeat(129))).toBe(false);
  });

  it('US-001 AC-13: mirrors the ACP probe error codes and timestamp rule', () => {
    expect(apiThreads.ACP_PROBE_ERROR_CODES).toEqual(pkg.ACP_PROBE_ERROR_CODES);
    expect(apiThreads.ACP_PROBE_ERROR_CODES).toEqual(['timeout', 'unavailable', 'error']);
    expect(apiThreads.ACP_PROBE_TIME_RE.source).toBe(pkg.ACP_PROBE_TIME_RE.source);
    expect(apiThreads.ACP_PROBE_TIME_RE.flags).toBe(pkg.ACP_PROBE_TIME_RE.flags);
  });

  it('pins ACP_EFFORT_RE and ACP_OFFER_LIMITS to the package', () => {
    expect(apiThreads.ACP_EFFORT_RE.source).toBe(pkg.ACP_EFFORT_RE.source);
    expect(apiThreads.ACP_EFFORT_RE.test('high')).toBe(true);
    expect(apiThreads.ACP_EFFORT_RE.test('x-high_2')).toBe(true);
    expect(apiThreads.ACP_EFFORT_RE.test('HIGH')).toBe(false);
    expect(apiThreads.ACP_EFFORT_RE.test('a'.repeat(33))).toBe(false);
    expect(apiThreads.ACP_OFFER_LIMITS).toEqual(pkg.ACP_OFFER_LIMITS);
    expect(apiThreads.ACP_OFFER_LIMITS).toEqual({ maxEfforts: 8 });
  });

  it('mirrors the three agents the package admits', () => {
    expect(apiThreads.THREAD_AGENTS).toEqual(['claude', 'codex', 'cursor']);
  });
});

describe('worktree limit mirror (review-deferred-lows US-005)', () => {
  it('AC-15: the API THREAD_LIMITS deep-equals the package and maxWorktrees is 100', () => {
    expect(apiThreads.THREAD_LIMITS).toEqual(pkg.THREAD_LIMITS);
    expect(apiThreads.THREAD_LIMITS.maxWorktrees).toBe(100);
  });
});
