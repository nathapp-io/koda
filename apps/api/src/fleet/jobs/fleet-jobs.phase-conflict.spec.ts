/** Missions: the message a second dispatch of one phase answers with. */
describe('fleet.phaseJobExists', () => {
  it.each(['en', 'zh'])('has the message in %s', (lang) => {
    const messages = require(`../../i18n/${lang}/fleet.json`) as { phaseJobExists?: Record<string, string> };
    expect(messages.phaseJobExists?.['409']).toEqual(expect.any(String));
  });
});
