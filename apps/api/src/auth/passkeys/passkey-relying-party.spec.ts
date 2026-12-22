import { passkeyRelyingParty } from './passkey-relying-party';

describe('passkeyRelyingParty', () => {
  it('AC-1: https host', () => {
    expect(passkeyRelyingParty('https://koda.example.test')).toEqual({ rpId: 'koda.example.test', origin: 'https://koda.example.test' });
  });
  it('AC-2: keeps port in origin, drops path', () => {
    expect(passkeyRelyingParty('https://koda.example.test:8443/app')).toEqual({ rpId: 'koda.example.test', origin: 'https://koda.example.test:8443' });
  });
  it('AC-3: http localhost', () => {
    expect(passkeyRelyingParty('http://localhost:3103')).toEqual({ rpId: 'localhost', origin: 'http://localhost:3103' });
  });
  it('AC-4: null', () => { expect(passkeyRelyingParty(null)).toBeNull(); });
  it('AC-5: IPv4', () => { expect(passkeyRelyingParty('https://192.168.1.10')).toBeNull(); });
  it('AC-6: IPv6', () => { expect(passkeyRelyingParty('https://[::1]:8443')).toBeNull(); });
  it('AC-7: http non-localhost', () => { expect(passkeyRelyingParty('http://koda.example.test')).toBeNull(); });
  it('refuses unparseable input', () => { expect(passkeyRelyingParty('not a url')).toBeNull(); });
});
