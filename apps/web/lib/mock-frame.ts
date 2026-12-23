/** Rules for showing a mock. Its HTML is untrusted model output: keep the frame locked. */
import type { MockDto, MockVersionDto } from './mock-types'

/** Content policy of the frame. It goes into a double-quoted attribute, so it must hold no `"`. */
export const MOCK_FRAME_POLICY
  = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'"

/** Never add `allow-same-origin`: with scripts allowed, the mock could reach the app. */
export const MOCK_FRAME_SANDBOX = 'allow-scripts'

export const MOCK_WIDTHS = [390, 768, 1280] as const

const LEADING_DOCTYPE = /^\uFEFF?\s*<!doctype[^>]*>/i
const MOCK_TOOL_NAMES = ['koda_publish_mock', 'koda_edit_mock'] as const
/** The line a publish or edit answers with (`publishedLine` in the API's `mock-tools.ts`): id, then version. */
const PUBLISHED_LINE = /mock (\S+) v(\d+): [a-z0-9-]+ \(\d+ bytes\)/

/**
 * Koda's own script inside the frame. It does three things: cancels link clicks, picks an element in comment mode
 * and draws numbered pins. It talks to the page only through `postMessage` (`lib/mock-frame-protocol.ts`, whose
 * shapes and anchor rules it repeats, since it cannot import).
 *
 * The mock's own script shares this document. So the helper is its first script, captures every DOM function and
 * accessor it needs before the mock can replace one, uses no array, string or regex method it did not capture, and
 * lets no handler throw. What it cannot prevent: the mock can post any message itself (the page treats every one as
 * untrusted), and can change or remove what the helper draws.
 *
 * It is a written string, not a function's `toString()`: the build may minify, transpile or instrument a function,
 * and the rewritten source could name things that do not exist in the frame. It must never contain `</script` or an
 * HTML comment opener.
 *
 * A disabled button gets no click event, so it cannot be picked; a `data-mock-id` on a wrapper is the way to comment
 * on one.
 *
 * In a `srcdoc` document a link's URL resolves against the embedding page, so a click on any link would navigate the
 * frame away from the mock: every one is cancelled, and an in-page one scrolls to its target.
 */
export const MOCK_FRAME_HELPER = String.raw`(function () {
  'use strict'
  var uncurry = Function.prototype.bind.bind(Function.prototype.call)
  var describe = Object.getOwnPropertyDescriptor
  function getter(owner, name) { return uncurry(describe(owner, name).get) }
  function method(owner, name) { return uncurry(owner[name]) }

  var win = window
  var doc = document
  var parentWindow = win.parent
  var post = method(parentWindow, 'postMessage')
  var listen = method(win, 'addEventListener')
  var frameRequest = method(win, 'requestAnimationFrame')
  var startTimer = method(win, 'setTimeout')
  var stopTimer = method(win, 'clearTimeout')
  var frameWidthOf = getter(win, 'innerWidth')

  var round = Math.round
  var isArray = Array.isArray
  var isInteger = Number.isInteger
  var define = Object.defineProperty
  var prototypeOf = Object.getPrototypeOf
  var objectPrototype = Object.prototype
  var has = method(objectPrototype, 'hasOwnProperty')
  var decode = decodeURIComponent
  var exec = method(RegExp.prototype, 'exec')
  var charCodeAt = method(String.prototype, 'charCodeAt')
  var slice = method(String.prototype, 'slice')

  var rootOf = getter(Document.prototype, 'documentElement')
  var bodyOf = getter(Document.prototype, 'body')
  var createElement = method(Document.prototype, 'createElement')
  var byId = method(Document.prototype, 'getElementById')
  var byName = method(Document.prototype, 'getElementsByName')
  var queryOne = method(Document.prototype, 'querySelector')
  var queryAll = method(Document.prototype, 'querySelectorAll')
  var listLength = getter(NodeList.prototype, 'length')
  var listItem = method(NodeList.prototype, 'item')

  var nodeTypeOf = getter(Node.prototype, 'nodeType')
  var parentOf = getter(Node.prototype, 'parentElement')
  var textOf = getter(Node.prototype, 'textContent')
  var setText = uncurry(describe(Node.prototype, 'textContent').set)
  var append = method(Node.prototype, 'appendChild')
  var connected = getter(Node.prototype, 'isConnected')
  var contains = method(Node.prototype, 'contains')
  var nameOf = getter(Element.prototype, 'localName')
  var namespaceOf = getter(Element.prototype, 'namespaceURI')
  var previousOf = getter(Element.prototype, 'previousElementSibling')
  var closest = method(Element.prototype, 'closest')
  var attributeOf = method(Element.prototype, 'getAttribute')
  var setAttribute = method(Element.prototype, 'setAttribute')
  var removeElement = method(Element.prototype, 'remove')
  var rectOf = method(Element.prototype, 'getBoundingClientRect')
  var scrollTo = method(Element.prototype, 'scrollIntoView')
  var classesOf = getter(Element.prototype, 'classList')
  var addClass = method(DOMTokenList.prototype, 'add')
  var removeClass = method(DOMTokenList.prototype, 'remove')
  var innerTextOf = describe(HTMLElement.prototype, 'innerText') ? getter(HTMLElement.prototype, 'innerText') : null

  var leftOf = getter(DOMRectReadOnly.prototype, 'left')
  var topOf = getter(DOMRectReadOnly.prototype, 'top')
  var widthOf = getter(DOMRectReadOnly.prototype, 'width')
  var heightOf = getter(DOMRectReadOnly.prototype, 'height')
  var targetOf = getter(Event.prototype, 'target')
  var typeOf = getter(Event.prototype, 'type')
  var preventDefault = method(Event.prototype, 'preventDefault')
  var stopPropagation = method(Event.prototype, 'stopPropagation')
  var stopImmediate = method(Event.prototype, 'stopImmediatePropagation')
  var clientXOf = getter(MouseEvent.prototype, 'clientX')
  var clientYOf = getter(MouseEvent.prototype, 'clientY')
  var dataOf = getter(MessageEvent.prototype, 'data')
  var sourceOf = getter(MessageEvent.prototype, 'source')

  var Mutations = win.MutationObserver
  var Resizes = win.ResizeObserver
  var observeMutations = Mutations && method(Mutations.prototype, 'observe')
  var takeMutations = Mutations && method(Mutations.prototype, 'takeRecords')
  var observeSize = Resizes && method(Resizes.prototype, 'observe')
  var disconnectSizes = Resizes && method(Resizes.prototype, 'disconnect')

  var MAX_PINS = 500
  var TEXT_READ = 2000
  var TEXT_MAX = 80
  var SELECTOR_MAX = 500
  var STEPS_MAX = 30
  var REPORT_GAP = 250
  var SELECTOR = /^body(?: > [A-Za-z][A-Za-z0-9-]{0,63}:nth-of-type\([1-9][0-9]{0,4}\)){0,30}$/
  var TAG = /^[A-Za-z][A-Za-z0-9-]{0,63}$/
  var ELEMENT_ID = /^[A-Za-z0-9_.:-]{1,64}$/
  var SPACE = /^(?!\uFEFF)\s$/
  var UNSEEN = /^(?!\u200C|\u200D|\uFE0E|\uFE0F)[\p{Cc}\u2028\u2029\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cs}\uFFF9-\uFFFB]$/u
  var COMMENTING = 'koda-commenting'
  var RESET = 'all:initial !important;box-sizing:border-box !important;margin:0 !important;'
  var LAYER = RESET + 'position:fixed !important;left:0 !important;top:0 !important;width:100% !important;' +
    'height:100% !important;overflow:hidden !important;pointer-events:none !important;z-index:2147483647 !important;'
  var PIN = RESET + 'position:absolute !important;display:block !important;transform:translate(-50%,-50%) !important;' +
    'min-width:22px !important;height:22px !important;padding:0 5px !important;border-radius:11px !important;' +
    'border:2px solid #fff !important;box-shadow:0 1px 4px rgba(0,0,0,.5) !important;color:#fff !important;' +
    'font:bold 11px/18px sans-serif !important;text-align:center !important;cursor:pointer !important;' +
    'pointer-events:auto !important;'
  var COLOUR = 'background:#2563eb !important;'
  var HOT = 'background:#dc2626 !important;outline:3px solid #facc15 !important;'

  var commenting = false
  var cursorStyle = null
  var layer = null
  var pins = []
  var sizes = null
  var scheduled = false
  var stale = false
  var reported = ''
  var cooling = 0

  function push(list, value) {
    define(list, list.length, { __proto__: null, value: value, writable: true, enumerable: true, configurable: true })
  }
  function send(message) { post(parentWindow, message, '*') }
  function on(target, type, handler) {
    listen(target, type, function (event) {
      try { handler(event) } catch (error) {}
    }, true)
  }
  function isElement(node) { return !!node && nodeTypeOf(node) === 1 }
  function clamp(value, low, high) { return value < low ? low : value > high ? high : value }

  function setCommenting(next) {
    commenting = next
    var root = rootOf(doc)
    if (next && !(cursorStyle && connected(cursorStyle))) {
      cursorStyle = createElement(doc, 'style')
      setText(cursorStyle, 'html.koda-commenting, html.koda-commenting * { cursor: crosshair !important }')
      append(root, cursorStyle)
    }
    if (next) addClass(classesOf(root), COMMENTING)
    else removeClass(classesOf(root), COMMENTING)
  }

  /* The element's 1-based place among its siblings of the same name, or 0 past five digits. */
  function placeOf(element, name) {
    var place = 1
    for (var node = previousOf(element); node; node = previousOf(node)) {
      if (nameOf(node) === name) place += 1
      if (place > 99999) return 0
    }
    return place
  }

  /* The deepest element on the way from body to target whose whole path fits the selector grammar, and that path. */
  function anchorOf(target) {
    var body = bodyOf(doc)
    var chain = []
    var node = target
    while (node && node !== body) {
      push(chain, node)
      node = parentOf(node)
    }
    var anchor = { element: body || rootOf(doc), selector: 'body' }
    if (!body || node !== body) return anchor
    for (var index = chain.length - 1, steps = 0; index >= 0 && steps < STEPS_MAX; index -= 1, steps += 1) {
      var name = nameOf(chain[index])
      var place = exec(TAG, name) && placeOf(chain[index], name)
      if (!place) break
      var selector = anchor.selector + ' > ' + name + ':nth-of-type(' + place + ')'
      if (selector.length > SELECTOR_MAX) break
      anchor = { element: chain[index], selector: selector }
    }
    return anchor
  }

  function elementIdOf(target) {
    for (var node = target; node; node = parentOf(node)) {
      var id = attributeOf(node, 'data-mock-id')
      if (id !== null) return exec(ELEMENT_ID, id) ? id : null
    }
    return null
  }

  function visibleText(element) {
    var raw = innerTextOf && namespaceOf(element) === 'http://www.w3.org/1999/xhtml'
      ? innerTextOf(element)
      : textOf(element)
    raw = slice(raw || '', 0, TEXT_READ)
    var text = ''
    var spaced = false
    for (var index = 0; index < raw.length; index += 1) {
      var code = charCodeAt(raw, index)
      var character = raw[index]
      if (code >= 0xd800 && code <= 0xdbff && index + 1 < raw.length) {
        var low = charCodeAt(raw, index + 1)
        if (low >= 0xdc00 && low <= 0xdfff) {
          character += raw[index + 1]
          index += 1
        }
      }
      if (exec(SPACE, character)) {
        spaced = text !== ''
        continue
      }
      if (exec(UNSEEN, character)) continue
      if (text.length + (spaced ? 1 : 0) + character.length > TEXT_MAX) break
      text += (spaced ? ' ' : '') + character
      spaced = false
    }
    return text
  }

  function pick(event, target) {
    var clicked = isElement(target) && target !== rootOf(doc) ? target : bodyOf(doc) || rootOf(doc)
    var anchor = anchorOf(clicked)
    var rect = rectOf(anchor.element)
    var width = widthOf(rect)
    var height = heightOf(rect)
    var area = width > 0 && height > 0
    var x = area ? round(clamp((clientXOf(event) - leftOf(rect)) / width, 0, 1) * 10000) / 10000 : 0.5
    var y = area ? round(clamp((clientYOf(event) - topOf(rect)) / height, 0, 1) * 10000) / 10000 : 0.5
    var text = visibleText(anchor.element)
    var frameWidth = clamp(round(frameWidthOf(win)), 1, 10000)
    var id = elementIdOf(clicked)
    send({ koda: 1, type: 'pick', anchor: id === null
      ? { selector: anchor.selector, text: text, x: x, y: y, frameWidth: frameWidth }
      : { mockElementId: id, selector: anchor.selector, text: text, x: x, y: y, frameWidth: frameWidth } })
  }

  function followLink(event, target) {
    var link = isElement(target) ? closest(target, 'a[href], area[href]') : null
    if (!link) return
    preventDefault(event)
    var href = attributeOf(link, 'href')
    if (href[0] !== '#') return
    var name = slice(href, 1)
    if (!name) return
    try { name = decode(name) } catch (error) {}
    var found = byId(doc, name)
    if (!found) {
      var named = byName(doc, name)
      for (var index = 0; index < listLength(named) && !found; index += 1) {
        var node = listItem(named, index)
        if (nameOf(node) === 'a') found = node
      }
    }
    if (found) scrollTo(found)
  }

  function pinOf(target) {
    for (var index = 0; index < pins.length; index += 1) {
      if (pins[index].button === target) return pins[index]
    }
    return null
  }

  function swallow(event) {
    stopPropagation(event)
    stopImmediate(event)
  }

  on(win, 'click', function (event) {
    var target = targetOf(event)
    var trusted = event.isTrusted
    var pin = pinOf(target)
    if (pin) {
      preventDefault(event)
      swallow(event)
      if (trusted) send({ koda: 1, type: 'pin', n: pin.n })
      return
    }
    /* A click the mock makes itself is not the person's pick. */
    if (commenting && trusted) {
      preventDefault(event)
      swallow(event)
      setCommenting(false)
      pick(event, target)
      return
    }
    followLink(event, target)
  })

  function guard(event) {
    if (!event.isTrusted || !(commenting || pinOf(targetOf(event)))) return
    /* Cancelling touchend would also cancel the click that makes the pick. */
    if (typeOf(event) !== 'touchend') preventDefault(event)
    swallow(event)
  }
  on(win, 'pointerdown', guard)
  on(win, 'pointerup', guard)
  on(win, 'mousedown', guard)
  on(win, 'mouseup', guard)
  on(win, 'touchend', guard)

  /*
   * The element of each pin. The fractions were measured on the element the selector names, so the pin goes there
   * when it can be trusted: when the pin has no data-mock-id, or the element with that id holds it. An id whose
   * element no longer holds it gets the pin at its centre. An id that is gone makes the pin missing, whatever the
   * selector still finds. Ids are compared as values; the selector was validated.
   */
  function resolve() {
    stale = false
    var marked = queryAll(doc, '[data-mock-id]')
    var total = listLength(marked)
    for (var index = 0; index < pins.length; index += 1) {
      var pin = pins[index]
      var element = queryOne(doc, pin.selector)
      var centred = false
      if (pin.id !== null) {
        var holder = null
        for (var at = 0; at < total && !holder; at += 1) {
          var node = listItem(marked, at)
          if (attributeOf(node, 'data-mock-id') === pin.id) holder = node
        }
        centred = !!holder && !(element && contains(holder, element))
        if (!holder || centred) element = holder
      }
      pin.centred = centred
      if (element !== pin.element) {
        pin.element = element
        if (element && sizes) observeSize(sizes, element)
      }
    }
  }

  /* Writes a style only when it changes, so that watching the document for changes cannot loop on our own. */
  function position() {
    for (var index = 0; index < pins.length; index += 1) {
      var pin = pins[index]
      var style = PIN + (pin.hot ? HOT : COLOUR)
      var rect = pin.element && connected(pin.element) ? rectOf(pin.element) : null
      if (rect && (widthOf(rect) > 0 || heightOf(rect) > 0)) {
        style += 'left:' + (leftOf(rect) + widthOf(rect) * (pin.centred ? 0.5 : pin.x)) + 'px !important;top:' +
          (topOf(rect) + heightOf(rect) * (pin.centred ? 0.5 : pin.y)) + 'px !important;'
      } else {
        style += 'display:none !important;'
      }
      if (style !== pin.style) {
        pin.style = style
        setAttribute(pin.button, 'style', style)
      }
    }
  }

  function missingPins() {
    var missing = []
    for (var index = 0; index < pins.length; index += 1) {
      if (!pins[index].element) push(missing, pins[index].n)
    }
    return missing
  }

  function keyOf(numbers) {
    var key = ''
    for (var index = 0; index < numbers.length; index += 1) key += numbers[index] + ','
    return key
  }

  function sendPlaced(missing) {
    reported = keyOf(missing)
    send({ koda: 1, type: 'placed', missing: missing })
    stopTimer(win, cooling)
    cooling = startTimer(win, cooled, REPORT_GAP)
  }

  /* After a change: only when the missing pins differ from those last reported, and not too soon after that. */
  function report() {
    if (cooling) return
    var missing = missingPins()
    if (keyOf(missing) !== reported) sendPlaced(missing)
  }

  function cooled() {
    cooling = 0
    try { report() } catch (error) {}
  }

  var watchers = []
  function render() {
    if (stale) resolve()
    position()
    for (var index = 0; index < watchers.length; index += 1) takeMutations(watchers[index])
  }

  function paint() {
    scheduled = false
    try {
      render()
      report()
    } catch (error) {}
  }

  /* Also the ResizeObserver's callback, so it must not throw either. */
  function schedule() {
    try {
      if (scheduled || !pins.length) return
      scheduled = true
      frameRequest(win, paint)
    } catch (error) {}
  }

  function draw(next) {
    if (layer) removeElement(layer)
    if (sizes) disconnectSizes(sizes)
    pins = next
    layer = createElement(doc, 'div')
    setAttribute(layer, 'style', LAYER)
    for (var index = 0; index < pins.length; index += 1) {
      var button = createElement(doc, 'button')
      setAttribute(button, 'type', 'button')
      setText(button, '' + pins[index].n)
      pins[index].button = button
      append(layer, button)
    }
    append(rootOf(doc), layer)
    if (Resizes) {
      sizes = sizes || new Resizes(schedule)
      observeSize(sizes, rootOf(doc))
      if (bodyOf(doc)) observeSize(sizes, bodyOf(doc))
    }
    stale = true
    render()
    /* Every pins message is answered at once. */
    sendPlaced(missingPins())
  }

  function own(record, key) { return has(record, key) ? record[key] : undefined }
  function isRecord(value) {
    if (typeof value !== 'object' || value === null) return false
    var prototype = prototypeOf(value)
    return prototype === objectPrototype || prototype === null
  }
  function isNumber(value) {
    return typeof value === 'number' && isInteger(value) && value >= 1 && value <= MAX_PINS
  }
  function isFraction(value) { return typeof value === 'number' && value >= 0 && value <= 1 }

  /* A copy of the pins, or null when anything about any of them is wrong. */
  function readPins(list) {
    if (!isArray(list) || list.length > MAX_PINS) return null
    var next = []
    var numbers = { __proto__: null }
    for (var index = 0; index < list.length; index += 1) {
      var raw = own(list, index)
      if (!isRecord(raw)) return null
      var n = own(raw, 'n')
      var id = own(raw, 'mockElementId')
      var selector = own(raw, 'selector')
      var x = own(raw, 'x')
      var y = own(raw, 'y')
      if (!isNumber(n) || numbers[n]) return null
      if (id !== undefined && !(typeof id === 'string' && exec(ELEMENT_ID, id))) return null
      if (typeof selector !== 'string' || selector.length > SELECTOR_MAX || !exec(SELECTOR, selector)) return null
      if (!isFraction(x) || !isFraction(y)) return null
      numbers[n] = true
      push(next, { n: n, id: id === undefined ? null : id, selector: selector, x: x, y: y,
        hot: own(raw, 'hot') === true, element: null, centred: false, button: null, style: '' })
    }
    return next
  }

  on(win, 'message', function (event) {
    if (!event.isTrusted || sourceOf(event) !== parentWindow) return
    var data = dataOf(event)
    if (!isRecord(data) || own(data, 'koda') !== 1) return
    var type = own(data, 'type')
    if (type === 'mode') {
      var wanted = own(data, 'commenting')
      if (typeof wanted === 'boolean') setCommenting(wanted)
    } else if (type === 'pins') {
      var next = readPins(own(data, 'pins'))
      if (next) draw(next)
    }
  })

  on(win, 'scroll', schedule)
  on(win, 'resize', schedule)

  function watch(options, changed) {
    if (!Mutations) return
    var watcher = new Mutations(function () {
      try {
        if (changed) stale = true
        schedule()
      } catch (error) {}
    })
    observeMutations(watcher, doc, options)
    push(watchers, watcher)
  }
  try {
    watch({ __proto__: null, subtree: true, childList: true, attributes: true, attributeFilter: ['data-mock-id'] }, true)
    watch({ __proto__: null, subtree: true, attributes: true, characterData: true }, false)
  } catch (error) {}

  var ready = false
  on(win, 'load', function (event) {
    if (ready || !event.isTrusted) return
    ready = true
    send({ koda: 1, type: 'ready' })
  })
})()`

/** The frame's `srcdoc`: the policy is always first, ahead of the helper and of anything the mock says. */
export function buildMockSrcdoc(html: string): string {
  const body = html.replace(LEADING_DOCTYPE, '')
  return `<!DOCTYPE html><meta http-equiv="Content-Security-Policy" content="${MOCK_FRAME_POLICY}"><script>${MOCK_FRAME_HELPER}</script>${body}`
}

/** The mock version a tool call stored, or null. */
export function mockForCall(mocks: MockDto[], callId: string): { mock: MockDto; version: MockVersionDto } | null {
  if (!callId) return null
  for (const mock of mocks) {
    const version = mock.versions.find(candidate => candidate.toolCallId === callId)
    if (version) return { mock, version }
  }
  return null
}

/** The mock version a publish or edit answer in `preview` names, or null. */
function mockForLine(mocks: MockDto[], preview: string): { mock: MockDto; version: MockVersionDto } | null {
  const line = PUBLISHED_LINE.exec(preview)
  if (!line) return null
  const mock = mocks.find(candidate => candidate.id === line[1])
  const version = mock?.versions.find(candidate => candidate.version === Number(line[2]))
  return mock && version ? { mock, version } : null
}

/**
 * The mock version a successful transcript entry stored, or null. The result line in the preview is exact on every
 * backend and is read first, under any tool name since ACP names are not verified. The call id is the fallback: it
 * is the transcript's only on the native backend, and it can repeat across jobs.
 */
export function mockForEntry(
  mocks: MockDto[],
  entry: { callId: string; name: string; isError: boolean | null; preview: string },
): { mock: MockDto; version: MockVersionDto } | null {
  if (entry.isError !== false) return null
  const byLine = mockForLine(mocks, entry.preview)
  if (byLine) return byLine
  return isMockToolName(entry.name) ? mockForCall(mocks, entry.callId) : null
}

/** True for a tool that writes a mock, also under a backend's `<prefix>__` name. */
export function isMockToolName(name: string): boolean {
  return MOCK_TOOL_NAMES.some(tool => name === tool || name.endsWith(`__${tool}`))
}
