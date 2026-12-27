import { isMaskableValue, parseMaskHosts } from './masked-variable';

describe('parseMaskHosts', () => {
  it.each([
    [['api.example.com'], ['api.example.com']],
    [['API.Example.com', 'eu.example.com'], ['api.example.com', 'eu.example.com']],
    [[], null],
    ['api.example.com', null],
    [['localhost'], null],
    [['10.0.0.1'], null],
    [['*.example.com'], null],
    [['https://api.example.com'], null],
    [['api.example.com:443'], null],
    [['api.example.com/v1'], null],
    [['-a.example.com'], null],
    [['a-.example.com'], null],
    [['api..example.com'], null],
    [['api.example.com.'], null],
    [['api.example.0x1f'], null],
    [['api.example.0X7F'], null],
    [['api.example.0x'], null],
    [['0x1f.example.com'], ['0x1f.example.com']],
    [['api.example.0xg'], ['api.example.0xg']],
    [['api.example.com\n'], null],
    [['\u212Aey.example.com'], null],
    [[7], null],
    [['api.example.com', 'API.example.com'], null],
    [Array.from({ length: 11 }, (_, i) => `h${i}.example.com`), null],
  ])('parseMaskHosts(%j) is %j', (hosts, expected) => expect(parseMaskHosts(hosts)).toEqual(expected));

  const label = 'a'.repeat(63);
  const longest = `${label}.${label}.${label}.${'b'.repeat(61)}`;

  it('takes a label of 63 characters and a host of 253, and no longer', () => {
    expect(parseMaskHosts([longest])).toEqual([longest]);
    expect(parseMaskHosts([`${longest}b`])).toBeNull();
    expect(parseMaskHosts([`${label}a.example.com`])).toBeNull();
  });

  it('takes ten hosts', () => {
    const hosts = Array.from({ length: 10 }, (_, i) => `h${i}.example.com`);

    expect(parseMaskHosts(hosts)).toEqual(hosts);
  });
});

describe('isMaskableValue', () => {
  it.each([
    ['dummy value', true],
    ['', false],
    ['a\nb', false],
    ['a\u0000', false],
    ['caf\u00e9', false],
    ['a'.repeat(8192), true],
    ['a'.repeat(8193), false],
  ])('isMaskableValue(%j) is %s', (value, expected) => expect(isMaskableValue(value)).toBe(expected));
});
