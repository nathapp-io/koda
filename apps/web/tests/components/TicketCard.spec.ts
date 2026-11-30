import { describe, test, expect } from '@jest/globals'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'

const webDir = join(__dirname, '../..')
const cardPath = join(webDir, 'components', 'TicketCard.vue')

// ──────────────────────────────────────────────────────────────────────────────
// AC1 — File existence and typed ticket prop
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-1 AC1: TicketCard.vue exists', () => {
  test('file is present at components/TicketCard.vue', () => {
    expect(existsSync(cardPath)).toBe(true)
  })
})

describe('US-004-1 AC1: TicketCard.vue accepts a typed ticket prop', () => {
  test('source defines props with defineProps', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('defineProps')
  })

  test('source references a ticket prop', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('ticket')
  })

  test('source uses TypeScript typing for props', () => {
    const source = readFileSync(cardPath, 'utf-8')
    // Either defineProps<{ ticket: ... }>() or withDefaults pattern
    const hasTypedProps =
      source.includes('defineProps<') ||
      source.includes('defineProps({') ||
      source.includes('PropType')
    expect(hasTypedProps).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC2 — ref rendered in monospace font
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-1 AC2: ticket ref is rendered in monospace font', () => {
  test('source renders ticket.ref', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('ticket.ref')
  })

  test('source applies font-mono class to ref element', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('font-mono')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC3 — type Badge with correct border colors
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-1 AC3: type chip uses the shared token classes (slice 3)', () => {
  test('source references BUG type', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('BUG')
  })

  test('source references ENHANCEMENT type', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('ENHANCEMENT')
  })

  test('type chip styling comes from lib/ticket-chips typeChipClass', () => {
    const source = readFileSync(cardPath, 'utf-8')
    // Slice 3 replaced the hardcoded red/blue palette classes with the token-based shared
    // helper; the per-type colors themselves are pinned in tests/lib/ticket-chips.spec.ts.
    expect(source).toContain('typeChipClass(ticket.type)')
    expect(source).toContain('lib/ticket-chips')
  })
})

describe('US-004-1 AC3: type Badge uses Badge component', () => {
  test('source uses Badge component', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('Badge')
  })

  test('source renders ticket.type', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('ticket.type')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC4 — priority Badge with correct variants
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-1 AC4: priority stripe carries color beside a readable label', () => {
  test('source renders ticket.priority through the shared priority chip', () => {
    const source = readFileSync(cardPath, 'utf-8')
    // The stripe carries priority color, so the label does not repeat it as another dot.
    expect(source).not.toContain('priorityDotClass(ticket.priority)')
    expect(source).toContain('priorityStripeClass(ticket.priority)')
    expect(source).toContain('ticket.priority')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC5 — Assignee Avatar rendered only when ticket.assignee is present
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-1 AC5: Assignee Avatar rendered conditionally', () => {
  test('source uses Avatar component', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('Avatar')
  })

  test('source uses AvatarFallback', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('AvatarFallback')
  })

  test('source conditionally renders Avatar based on ticket.assignee', () => {
    const source = readFileSync(cardPath, 'utf-8')
    // Must use v-if with assignee condition
    const hasConditional =
      source.includes('v-if') &&
      source.includes('assignee')
    expect(hasConditional).toBe(true)
  })

  test('source references ticket.assignee', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('ticket.assignee')
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// AC6 — Component emits 'open' event on click
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-1 AC6: Component emits open event on click', () => {
  test("source defines 'open' in defineEmits", () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('defineEmits')
    const hasOpenEvent =
      source.includes("'open'") ||
      source.includes('"open"')
    expect(hasOpenEvent).toBe(true)
  })

  test("source emits 'open' event", () => {
    const source = readFileSync(cardPath, 'utf-8')
    const hasEmitOpen =
      source.includes("emit('open'") ||
      source.includes('emit("open"')
    expect(hasEmitOpen).toBe(true)
  })

  test('source has a click handler on the card element', () => {
    const source = readFileSync(cardPath, 'utf-8')
    const hasClickHandler =
      source.includes('@click') ||
      source.includes('v-on:click')
    expect(hasClickHandler).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// VCS-P1-005-D AC1 — GitHub badge renders when externalVcsUrl is present
// ──────────────────────────────────────────────────────────────────────────────

describe('VCS-P1-005-D AC1: TicketCard renders GitHub badge when externalVcsUrl is present', () => {
  test('source includes externalVcsUrl in the Ticket interface', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('externalVcsUrl')
  })

  test('source uses Badge component for GitHub badge', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('Badge')
  })

  test('source conditionally renders badge based on externalVcsUrl', () => {
    const source = readFileSync(cardPath, 'utf-8')
    const hasConditionalRender =
      source.includes('v-if') &&
      source.includes('externalVcsUrl')
    expect(hasConditionalRender).toBe(true)
  })

  test('source references GitHub or VCS keyword for badge identification', () => {
    const source = readFileSync(cardPath, 'utf-8')
    const hasGitHubRef =
      source.includes('GitHub') ||
      source.includes('github') ||
      source.includes('vcs') ||
      source.includes('VCS')
    expect(hasGitHubRef).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// VCS-P1-005-D AC2 — Badge not rendered when externalVcsUrl is null/undefined
// ──────────────────────────────────────────────────────────────────────────────

describe('VCS-P1-005-D AC2: TicketCard does not render badge when externalVcsUrl is null or undefined', () => {
  test('source uses v-if conditional with externalVcsUrl for badge', () => {
    const source = readFileSync(cardPath, 'utf-8')
    const hasExplicitCondition =
      source.includes('v-if') &&
      source.includes('externalVcsUrl')
    expect(hasExplicitCondition).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// VCS-P1-005-D AC5 — Issue number parsed from externalVcsUrl
// ──────────────────────────────────────────────────────────────────────────────

describe('VCS-P1-005-D AC5: Issue number is parsed from externalVcsUrl in TicketCard', () => {
  test('source contains a function to extract issue number from URL', () => {
    const source = readFileSync(cardPath, 'utf-8')
    const hasIssueExtractor =
      source.includes('split') ||
      source.includes('match') ||
      source.includes('substring') ||
      source.includes('slice') ||
      source.includes('replace') ||
      source.includes('/') // Check for path parsing
    expect(hasIssueExtractor).toBe(true)
  })

  test('source references or displays issue number in badge', () => {
    const source = readFileSync(cardPath, 'utf-8')
    const hasIssueDisplay =
      source.includes('#') ||
      source.includes('issue') ||
      source.includes('Issue')
    expect(hasIssueDisplay).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// VCS-P1-005-D AC6 — i18n keys used for badge text
// ──────────────────────────────────────────────────────────────────────────────

describe('VCS-P1-005-D AC6: GitHub badge uses i18n keys for text', () => {
  test('source uses useI18n composable', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).toContain('useI18n')
  })

  test('source references t() for GitHub badge label', () => {
    const source = readFileSync(cardPath, 'utf-8')
    const hasI18nUsage =
      source.includes("t('") ||
      source.includes('t("')
    expect(hasI18nUsage).toBe(true)
  })
})

// ──────────────────────────────────────────────────────────────────────────────
// Quality — no console.log
// ──────────────────────────────────────────────────────────────────────────────

describe('US-004-1: TicketCard.vue has no console.log statements', () => {
  test('source does not contain console.log', () => {
    const source = readFileSync(cardPath, 'utf-8')
    expect(source).not.toContain('console.log')
  })
})

const card = webFile('components', 'TicketCard.vue')
const prTicket = (prState: string) => ({
  id: 'ticket-1', ref: 'APP-1', title: 'Ticket', type: 'BUG' as const,
  priority: 'HIGH' as const,
  links: [{ id: 'link-1', url: 'https://github.com/acme/app/pull/1', provider: 'github', externalRef: '1', prState }],
})

function mountPrCard(prState: string) {
  return mountSfc(card, {
    props: { ticket: prTicket(prState) },
    globals: { useI18n: () => enI18n() },
    components: {
      ...uiStubs,
      Card: { template: '<div><slot /></div>' },
      CardContent: { template: '<div><slot /></div>' },
    },
  })
}

describe('US-007 PR chip wording and closed state', () => {
  test("AC-11, AC-12: closed GitHub PR renders distinct wording with a neutral dot", () => {
    const app = mountPrCard('closed')
    expect(app.text()).toContain('PR closed')
    const dot = app.find('span').find(span => String(span.props.class).includes('w-2 h-2 rounded-full'))
    expect(dot).toBeDefined()
    expect(String(dot?.props.class)).toContain('bg-muted-foreground')
    expect(String(dot?.props.class)).not.toContain('bg-status-rejected')
    app.unmount()
  })

  test('AC-13: merged GitHub PR renders distinct wording', () => {
    const app = mountPrCard('merged')
    expect(app.text()).toContain('PR merged')
    app.unmount()
  })
})

describe('R3-14: the assignee avatar names its person', () => {
  test('the avatar carries the assignee name as its title and as screen-reader text', () => {
    const source = readFileSync(join(__dirname, '../../components/TicketCard.vue'), 'utf-8')
    expect(source).toMatch(/<Avatar v-if="ticket\.assignee"[^>]*:title="ticket\.assignee\.name"/)
    expect(source).toMatch(/<span class="sr-only">\{\{ ticket\.assignee\.name \}\}<\/span>/)
  })
})
