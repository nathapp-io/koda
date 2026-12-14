import { describe, expect, test } from '@jest/globals'
import { decodeApprovalPreview } from '~/lib/approval-preview'
import type {
  ClosurePreview, CreationPreview, EditPreview, GenericPreview, LinksPreview, PreviewContainerNode, PreviewNode, PreviewValueNode,
} from '~/lib/approval-preview'
import type { ApprovalRequestDetail } from '~/lib/approval-requests'

/** One engine detail, as `GET /approvals/:id` answers it. */
const detail = (over: Partial<ApprovalRequestDetail> = {}): ApprovalRequestDetail => ({
  id: 'r1',
  permissionKey: 'ticket.create',
  projectId: 'p1',
  actorType: 'AGENT',
  actorId: 'a1',
  onBehalfOfType: null,
  onBehalfOfId: null,
  origin: 'api',
  redeem: true,
  requiredMode: 'human',
  status: 'pending',
  satisfiedBy: null,
  approverType: null,
  approverId: null,
  expiresAt: '2026-11-01T00:00:00Z',
  decidedAt: null,
  settledAt: null,
  createdAt: '2026-10-31T00:00:00Z',
  input: null,
  result: null,
  details: null,
  decisions: [],
  ...over,
})

/** The assistant executor's wrapper for a thread turn. */
const threadWrapper = (args: unknown) => ({ projectId: 'p1', threadId: 't1', jobId: 'j1', args })

/** The same wrapper on the MCP path, which supplies a null threadId and jobId. */
const mcpWrapper = (args: unknown) => ({ projectId: 'p1', threadId: null, jobId: null, args })

/** The decoder's creation branch, or a failure naming what came back instead. */
function creation(input: unknown, permissionKey = 'ticket.create'): CreationPreview {
  const preview = decodeApprovalPreview(detail({ permissionKey, input }))
  if (preview.kind !== 'creation') throw new Error(`expected a creation preview, got ${preview.kind}`)
  return preview
}

/** One proposed ticket of a batch, with only the fields the caller names. */
const draft = (i: number, over: Record<string, unknown> = {}) => ({
  type: 'TASK',
  title: `Ticket ${i}`,
  ...over,
})

/** The decoder's edit branch, or a failure naming what came back instead. */
function edit(input: unknown, permissionKey = 'ticket.update'): EditPreview {
  const preview = decodeApprovalPreview(detail({ permissionKey, input }))
  if (preview.kind !== 'edit') throw new Error(`expected an edit preview, got ${preview.kind}`)
  return preview
}

/** The decoder's closure branch, or a failure naming what came back instead. */
function closure(input: unknown): ClosurePreview {
  const preview = decodeApprovalPreview(detail({ permissionKey: 'ticket.transition.close', input }))
  if (preview.kind !== 'closure') throw new Error(`expected a closure preview, got ${preview.kind}`)
  return preview
}

/** The decoder's links branch, or a failure naming what came back instead. */
function links(input: unknown): LinksPreview {
  const preview = decodeApprovalPreview(detail({ permissionKey: 'ticket.link.add', input }))
  if (preview.kind !== 'links') throw new Error(`expected a links preview, got ${preview.kind}`)
  return preview
}

/** The decoder's fallback branch, or a failure naming what came back instead. */
function generic(input: unknown, permissionKey = 'ticket.create'): GenericPreview {
  const preview = decodeApprovalPreview(detail({ permissionKey, input }))
  if (preview.kind !== 'generic') throw new Error(`expected a generic preview, got ${preview.kind}`)
  return preview
}

// ─────────────────────────────────────────────────────────────────────────────
// US-003 AC-1 — a batch of assistant creations becomes ordered rows
// ─────────────────────────────────────────────────────────────────────────────

describe('US-003 AC-1: assistant ticket.create batches decode to ordered rows', () => {
  test('AC-1: twenty tickets keep their order, type, title, description and effective priority', () => {
    const batch = Array.from({ length: 20 }, (_, i) => draft(i + 1, {
      type: i % 2 === 0 ? 'TASK' : 'BUG',
      description: `Body of ${i + 1}`,
    }))
    const preview = creation(threadWrapper({ tickets: batch }))

    expect(preview.source).toBe('assistant')
    expect(preview.rows.map((row) => row.index)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
    expect(preview.rows.map((row) => row.title)).toEqual(batch.map((ticket) => ticket.title))
    expect(preview.rows.map((row) => row.type)).toEqual(batch.map((ticket) => ticket.type))
    expect(preview.rows.every((row) => row.description?.startsWith('Body of '))).toBe(true)
    // No item submitted a priority, so every row carries the operation's default.
    expect(preview.rows.every((row) => row.priority === 'MEDIUM')).toBe(true)
    expect(preview.rows.every((row) => row.prioritySubmitted === false)).toBe(true)
  })

  test('AC-1 (edge): one ticket decodes to a single row, its omitted description kept null', () => {
    const preview = creation(threadWrapper({ tickets: [draft(1, { priority: 'CRITICAL' })] }))

    expect(preview.rows).toHaveLength(1)
    expect(preview.rows[0]).toMatchObject({
      index: 1, type: 'TASK', title: 'Ticket 1', description: null, priority: 'CRITICAL', prioritySubmitted: true,
    })
  })

  test('AC-1: a thread wrapper and an MCP wrapper (null threadId and jobId) decode identically', () => {
    const args = { tickets: [draft(1, { description: 'Drop the retry' }), draft(2)] }
    const thread = creation(threadWrapper(args))
    const mcp = creation(mcpWrapper(args))

    expect(mcp.rows).toEqual(thread.rows)
    expect(mcp.counts).toEqual(thread.counts)
  })

  test('AC-1 (edge): decoding leaves the frozen input untouched, so the raw view can still show it', () => {
    const input = deepFreeze(threadWrapper({ tickets: [draft(1, { description: 'Keep me' })] }))

    const preview = creation(input)

    expect(preview.input).toBe(input)
    expect(input.args.tickets[0].description).toBe('Keep me')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-003 AC-2 / AC-3 — the priority counts and the REST wrapper
// ─────────────────────────────────────────────────────────────────────────────

describe('US-003 AC-2: the batch counts explicit and defaulted priorities', () => {
  test('AC-2: two explicit HIGH and seven omitted assistant priorities count as two HIGH and seven MEDIUM', () => {
    const tickets = [
      draft(1, { priority: 'HIGH' }),
      draft(2, { priority: 'HIGH' }),
      ...Array.from({ length: 7 }, (_, i) => draft(i + 3)),
    ]

    const preview = creation(threadWrapper({ tickets }))

    expect(preview.rows).toHaveLength(9)
    expect(preview.counts).toEqual([{ priority: 'HIGH', count: 2 }, { priority: 'MEDIUM', count: 7 }])
  })
})

describe('US-003 AC-3: a REST ticket.create wrapper is one row', () => {
  test('AC-3: the REST wrapper maps to one row counted as MEDIUM for the omitted priority', () => {
    const preview = creation({ slug: 'koda', ticket: { type: 'BUG', title: 'Save fails on reconnect' } })

    expect(preview.source).toBe('rest')
    expect(preview.rows).toHaveLength(1)
    expect(preview.rows[0]).toMatchObject({
      index: 1, type: 'BUG', title: 'Save fails on reconnect', description: null, priority: 'MEDIUM', prioritySubmitted: false,
    })
    expect(preview.counts).toEqual([{ priority: 'MEDIUM', count: 1 }])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-003 AC-8 — anything the decoder cannot classify is generic
// ─────────────────────────────────────────────────────────────────────────────

describe('US-003 AC-8: unclassifiable payloads fall back to the generic preview', () => {
  test('AC-8: a payload carrying both wrappers at once is generic', () => {
    const both = { ...threadWrapper({ tickets: [draft(1)] }), slug: 'koda' }

    expect(generic(both, 'ticket.create').input).toBe(both)
  })

  test('AC-8: a payload whose shape belongs to another permission is generic', () => {
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.link.add',
      input: { slug: 'koda', ticket: { type: 'BUG', title: 'Save fails' } },
    })).kind).toBe('generic')
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.create',
      input: { slug: 'koda', ref: 'KOD-42', patch: { priority: 'HIGH' } },
    })).kind).toBe('generic')
  })

  test('AC-8: an incomplete item is generic — no title, an unknown priority, an unknown link type', () => {
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.create',
      input: threadWrapper({ tickets: [draft(1), { type: 'BUG' }] }),
    })).kind).toBe('generic')
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.create',
      input: threadWrapper({ tickets: [draft(1, { priority: 'URGENT' })] }),
    })).kind).toBe('generic')
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.update',
      input: threadWrapper({ ref: 'KOD-42', status: 'DONE' }),
    })).kind).toBe('generic')
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.link.add',
      input: threadWrapper({ links: [{ ref: 'KOD-1', url: 'https://example.test', linkType: 'gist' }] }),
    })).kind).toBe('generic')
  })

  test('AC-8: an edit that submits no field at all is generic', () => {
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.update',
      input: { slug: 'koda', ref: 'KOD-42', patch: {} },
    })).kind).toBe('generic')
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.update',
      input: threadWrapper({ ref: 'KOD-42' }),
    })).kind).toBe('generic')
  })

  test('AC-8: a REST creation is one draft object, not a wrapper around an array', () => {
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.create',
      input: { slug: 'koda', ticket: [{ type: 'BUG', title: 'Save fails' }] },
    })).kind).toBe('generic')
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.create',
      input: { slug: 'koda' },
    })).kind).toBe('generic')
  })

  test('AC-8: an empty and an oversized batch are both generic', () => {
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.create',
      input: threadWrapper({ tickets: [] }),
    })).kind).toBe('generic')
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.create',
      input: threadWrapper({ tickets: Array.from({ length: 21 }, (_, i) => draft(i + 1)) }),
    })).kind).toBe('generic')
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.link.add',
      input: threadWrapper({ links: [] }),
    })).kind).toBe('generic')
  })

  test('AC-8: a permission with no structured preview at all is generic and labelled', () => {
    const preview = generic({ name: 'needs-triage' }, 'label.create')

    expect(preview.permissionKey).toBe('label.create')
    expect(preview.nodes.map((node) => node.label)).toEqual(['name'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-003 AC-9 — unknown fields keep a labelled remainder on a recognized operation
// ─────────────────────────────────────────────────────────────────────────────

describe('US-003 AC-9: unrecognized fields stay in a labelled remainder', () => {
  test('AC-9: wrapper, argument and item extras are kept where they appeared', () => {
    const preview = creation({
      projectId: 'p1',
      threadId: 't1',
      jobId: 'j1',
      args: { tickets: [draft(1, { labels: ['bug'] })], dryRun: true },
      traceId: 'abc-123',
    })

    expect(preview.remainder.map((node) => node.label).sort()).toEqual(['dryRun', 'traceId'])
    expect(preview.rows[0].remainder.map((node) => node.label)).toEqual(['labels'])
  })

  test('AC-9: a REST wrapper keeps its extra top-level and ticket fields', () => {
    const preview = creation({
      slug: 'koda',
      ticket: { type: 'BUG', title: 'Save fails', assignee: 'u1' },
      notify: true,
    })

    expect(preview.remainder.map((node) => node.label)).toEqual(['notify'])
    expect(preview.rows[0].remainder.map((node) => node.label)).toEqual(['assignee'])
  })

  test('AC-9: an edit keeps the patch fields it does not show, and a close its extra fields', () => {
    const editPreview = edit({ slug: 'koda', ref: 'KOD-42', patch: { priority: 'HIGH', labels: ['bug'] }, dryRun: true })

    expect(editPreview.remainder.map((node) => node.label).sort()).toEqual(['dryRun', 'labels'])

    const closurePreview = closure({ slug: 'koda', ref: 'KOD-42', body: 'Duplicate', notify: true })

    expect(closurePreview.remainder.map((node) => node.label)).toEqual(['notify'])
  })

  test('AC-9: a recognized operation with nothing extra has an empty remainder', () => {
    expect(creation(threadWrapper({ tickets: [draft(1)] })).remainder).toEqual([])
    expect(edit({ slug: 'koda', ref: 'KOD-42', patch: { priority: 'HIGH' } }).remainder).toEqual([])
    expect(links(threadWrapper({ links: [{ ref: 'KOD-1', url: 'https://example.test' }] })).rows[0].remainder).toEqual([])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-003 AC-10 — the generic tree keeps every JSON shape distinct
// ─────────────────────────────────────────────────────────────────────────────

describe('US-003 AC-10: the generic tree represents empty containers and scalars distinctly', () => {
  test('AC-10: nested arrays, empty containers, null, false and zero each read as themselves', () => {
    const preview = generic({
      nested: [[1, 2], []],
      emptyObject: {},
      emptyArray: [],
      nothing: null,
      off: false,
      zero: 0,
      blank: '',
    })

    const nested = container(node(preview.nodes, 'nested'))
    expect(nested.kind).toBe('array')
    expect(nested.count).toBe(2)
    expect(nested.children.map((child) => child.label)).toEqual(['[0]', '[1]'])

    const pair = container(node(nested.children, '[0]'))
    expect(pair.children.map((child) => child.label)).toEqual(['[0]', '[1]'])
    expect(pair.children.map((child) => scalar(child).text)).toEqual(['1', '2'])

    const noneLeft = container(node(nested.children, '[1]'))
    expect(noneLeft.kind).toBe('array')
    expect(noneLeft.count).toBe(0)
    expect(noneLeft.children).toEqual([])

    const emptyObject = container(node(preview.nodes, 'emptyObject'))
    const emptyArray = container(node(preview.nodes, 'emptyArray'))
    expect(emptyObject.kind).toBe('object')
    expect(emptyObject.count).toBe(0)
    expect(emptyArray.kind).toBe('array')
    expect(emptyArray.count).toBe(0)

    expect(scalar(node(preview.nodes, 'nothing')).kind).toBe('null')
    expect(scalar(node(preview.nodes, 'nothing')).text).toBe('null')
    expect(scalar(node(preview.nodes, 'off')).kind).toBe('boolean')
    expect(scalar(node(preview.nodes, 'off')).text).toBe('false')
    expect(scalar(node(preview.nodes, 'zero')).kind).toBe('number')
    expect(scalar(node(preview.nodes, 'zero')).text).toBe('0')
    expect(scalar(node(preview.nodes, 'blank')).kind).toBe('string')
    expect(scalar(node(preview.nodes, 'blank')).text).toBe('')
  })

  test('AC-10: a non-container input is one unnamed node', () => {
    expect(generic('just text').nodes).toEqual([{ kind: 'string', label: '', text: 'just text' }])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-003 AC-11 — the tree stops expanding at depth six
// ─────────────────────────────────────────────────────────────────────────────

describe('US-003 AC-11: the sixth level is display text, not more nodes', () => {
  test('AC-11: a shallow subtree is fully expanded', () => {
    const preview = generic({ a: { b: { c: 'v' } } })

    const a = container(node(preview.nodes, 'a'))
    const b = container(node(a.children, 'b'))
    expect(scalar(node(b.children, 'c')).text).toBe('v')
  })

  test('AC-11: the subtree at depth six is escaped display text with no children', () => {
    const preview = generic({ a: { b: { c: { d: { e: { f: 'deep' } } } } } })

    const a = container(node(preview.nodes, 'a'))
    const b = container(node(a.children, 'b'))
    const c = container(node(b.children, 'c'))
    const d = container(node(c.children, 'd'))
    const e = node(d.children, 'e')

    expect(e.kind).toBe('text')
    expect(displayOf(e)).toBe('{"f":"deep"}')
    expect('children' in e).toBe(false)
  })

  test('AC-11 (edge): the flattened subtree makes invisible characters visible', () => {
    const preview = generic({ a: { b: { c: { d: { e: { f: 'x\u200b<script>alert(1)</script>' } } } } } })

    const a = container(node(preview.nodes, 'a'))
    const b = container(node(a.children, 'b'))
    const c = container(node(b.children, 'c'))
    const d = container(node(c.children, 'd'))
    const text = displayOf(node(d.children, 'e'))

    expect(text).toContain('<U+200B>')
    expect(text).not.toContain('\u200b')
    expect(text).toContain('<script>alert(1)</script>')
  })
})

/** Freeze every object of a value, so a decoder that writes to it throws instead of passing quietly. */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  return Object.freeze(value)
}

/** The node labelled `label`, or a failure naming the labels that were there. */
function node(nodes: readonly PreviewNode[], label: string): PreviewNode {
  const found = nodes.find((candidate) => candidate.label === label)
  if (found === undefined) throw new Error(`no node labelled ${label}; labels are ${nodes.map((n) => n.label).join(', ')}`)
  return found
}

/** The node as a container, or a failure naming what it actually was. */
function container(candidate: PreviewNode): PreviewContainerNode {
  if (candidate.kind !== 'object' && candidate.kind !== 'array') {
    throw new Error(`expected a container, got ${candidate.kind}`)
  }
  return candidate
}

/** The node as a scalar, or a failure naming what it actually was. */
function scalar(candidate: PreviewNode): PreviewValueNode {
  if (candidate.kind === 'object' || candidate.kind === 'array' || candidate.kind === 'text') {
    throw new Error(`expected a scalar, got ${candidate.kind}`)
  }
  return candidate
}

/** The display text of a text node, or a failure naming what it actually was. */
function displayOf(candidate: PreviewNode): string {
  if (candidate.kind !== 'text') throw new Error(`expected display text, got ${candidate.kind}`)
  return candidate.text
}

// ─────────────────────────────────────────────────────────────────────────────
// US-003 AC-4 — only the submitted edit fields, exactly as submitted
// ─────────────────────────────────────────────────────────────────────────────

describe('US-003 AC-4: edits carry exactly the submitted fields', () => {
  test('AC-4: an assistant edit keeps the fields it submitted and no others', () => {
    const preview = edit(threadWrapper({ ref: 'KOD-42', priority: 'HIGH' }))

    expect(preview.source).toBe('assistant')
    expect(preview.ref).toBe('KOD-42')
    expect(preview.fields).toEqual([{ key: 'priority', value: 'HIGH' }])
  })

  test('AC-4: an assistant empty-string description is submitted, and a missing title is not', () => {
    const preview = edit(threadWrapper({ ref: 'KOD-42', description: '' }))

    expect(preview.fields).toEqual([{ key: 'description', value: '' }])
  })

  test('AC-4: a REST patch keeps an explicit null description and an unchanged explicit title', () => {
    const cleared = edit({ slug: 'koda', ref: 'KOD-42', patch: { description: null } })
    const unedited = edit({ slug: 'koda', ref: 'KOD-42', patch: { title: 'Save fails on reconnect', priority: 'HIGH' } })

    expect(cleared.source).toBe('rest')
    expect(cleared.fields).toEqual([{ key: 'description', value: null }])
    expect(unedited.fields).toEqual([
      { key: 'title', value: 'Save fails on reconnect' },
      { key: 'priority', value: 'HIGH' },
    ])
  })

  test('AC-4 (edge): a REST empty-string description stays an empty string, not a null', () => {
    expect(edit({ slug: 'koda', ref: 'KOD-42', patch: { description: '' } }).fields)
      .toEqual([{ key: 'description', value: '' }])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-003 AC-5 — a transition patch holding a status is an edit
// ─────────────────────────────────────────────────────────────────────────────

describe('US-003 AC-5: a status patch on a transition permission is an edit', () => {
  test('AC-5: a patch containing status is an edit on ticket.transition.start', () => {
    const preview = edit({ slug: 'koda', ref: 'KOD-7', patch: { status: 'IN_PROGRESS' } }, 'ticket.transition.start')

    expect(preview.ref).toBe('KOD-7')
    expect(preview.fields).toEqual([{ key: 'status', value: 'IN_PROGRESS' }])
  })

  test('AC-5 (edge): the status is kept beside the companion fields the same patch submitted', () => {
    const preview = edit(
      { slug: 'koda', ref: 'KOD-7', patch: { status: 'IN_PROGRESS', priority: 'HIGH' } },
      'ticket.transition.start',
    )

    expect(preview.fields).toEqual([{ key: 'priority', value: 'HIGH' }, { key: 'status', value: 'IN_PROGRESS' }])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-003 AC-6 — the closure, its reference and its reason
// ─────────────────────────────────────────────────────────────────────────────

describe('US-003 AC-6: a close request decodes to a reference and a reason', () => {
  test('AC-6: a nonblank string body is the closure reason, kept verbatim', () => {
    const preview = closure({ slug: 'koda', ref: 'KOD-42', body: 'Duplicate of KOD-1 — see #12' })

    expect(preview.ref).toBe('KOD-42')
    expect(preview.reason).toBe('Duplicate of KOD-1 — see #12')
  })

  test('AC-6 (edge): a blank body is not a closure, while a nonblank one is', () => {
    const input = (body: string) => ({ slug: 'koda', ref: 'KOD-42', body })

    expect(closure(input('Duplicate of KOD-1')).reason).toBe('Duplicate of KOD-1')
    expect(decodeApprovalPreview(detail({
      permissionKey: 'ticket.transition.close',
      input: input('   '),
    })).kind).toBe('generic')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// US-003 AC-7 — link rows
// ─────────────────────────────────────────────────────────────────────────────

describe('US-003 AC-7: link operations decode to reference, URL and optional type', () => {
  test('AC-7: assistant links keep their order, their URLs and the types they supplied', () => {
    const preview = links(threadWrapper({
      links: [
        { ref: 'KOD-1', url: 'https://github.com/o/r/pull/1', linkType: 'pr' },
        { ref: 'KOD-2', url: 'https://example.test/notes' },
      ],
    }))

    expect(preview.source).toBe('assistant')
    expect(preview.rows.map(({ index, ref, url, linkType }) => ({ index, ref, url, linkType }))).toEqual([
      { index: 1, ref: 'KOD-1', url: 'https://github.com/o/r/pull/1', linkType: 'pr' },
      { index: 2, ref: 'KOD-2', url: 'https://example.test/notes', linkType: null },
    ])
  })

  test('AC-7: a REST link is one row carrying the wrapper\'s reference and the submitted type', () => {
    const preview = links({ slug: 'koda', ref: 'KOD-3', link: { url: 'https://example.test/wiki', linkType: 'wiki' } })

    expect(preview.source).toBe('rest')
    expect(preview.rows.map(({ index, ref, url, linkType }) => ({ index, ref, url, linkType }))).toEqual([
      { index: 1, ref: 'KOD-3', url: 'https://example.test/wiki', linkType: 'wiki' },
    ])
  })
})
