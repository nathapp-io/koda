import { ValidationAppException } from '@nathapp/nestjs-common';
import { MOCK_LIST_MAX_PAGE, parseMockListQuery } from './mock-list-query';
import { MocksController } from './mocks.controller';

describe('parseMockListQuery', () => {
  it('lists active mocks, 50 to the first page, when nothing is asked', () => {
    expect(parseMockListQuery({})).toEqual({ filter: { status: 'ACTIVE' }, page: 1, limit: 50 });
  });

  it.each([['active', 'ACTIVE'], ['archived', 'ARCHIVED'], ['all', 'ALL']])('reads status=%s', (status, expected) => {
    expect(parseMockListQuery({ status }).filter.status).toBe(expected);
  });

  it('reads every filter and the page', () => {
    const ticketId = 't'.repeat(64);

    expect(parseMockListQuery({ approved: 'true', openComments: 'true', ticketId, page: '3', limit: '1' })).toEqual({
      filter: { status: 'ACTIVE', approved: true, openComments: true, ticketId }, page: 3, limit: 1,
    });
    expect(parseMockListQuery({ approved: 'false', limit: '50' }).filter.approved).toBe(false);
  });

  it('takes a page up to the maximum that the API schema declares', () => {
    expect(parseMockListQuery({ page: String(MOCK_LIST_MAX_PAGE) }).page).toBe(MOCK_LIST_MAX_PAGE);

    const parameters: Array<{ name?: string; schema?: { maximum?: number } }> = Reflect.getMetadata(
      'swagger/apiParameters', MocksController.prototype.listForProject,
    );
    expect(parameters.find((parameter) => parameter.name === 'page')?.schema?.maximum).toBe(MOCK_LIST_MAX_PAGE);
  });

  it.each<[string, unknown]>([
    ['status', 'ACTIVE'], ['status', 'deleted'], ['status', ''], ['status', 'constructor'], ['status', ['all', 'all']],
    ['approved', 'yes'], ['approved', '1'], ['approved', ''],
    ['openComments', 'false'], ['openComments', ''],
    ['ticketId', ''], ['ticketId', 't'.repeat(65)], ['ticketId', ['a', 'b']], ['ticketId', 'a\u0000b'],
    ['page', '0'], ['page', '-1'], ['page', '1.5'], ['page', 'two'], ['page', ''], ['page', '1000000'],
    ['limit', '0'], ['limit', '51'], ['limit', '1e1'], ['limit', ''],
  ])('refuses %s=%j with mocks.input naming the field', (field, value) => {
    let refusal: unknown;
    try {
      parseMockListQuery({ [field]: value });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ValidationAppException);
    expect(refusal).toMatchObject({ prefix: 'mocks.input', args: { reason: field } });
  });
});
