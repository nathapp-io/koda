import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreateHeartbeatDto, UpdateHeartbeatDto } from './heartbeat.dto';

const failing = (type: new () => object, body: object): string[] =>
  validateSync(plainToInstance(type, body) as object).map((error) => error.property);

describe('heartbeat DTOs', () => {
  it('refuse a name PostgreSQL cannot store', () => {
    const rest = { intervalSec: 86_400, graceSec: 3_600 };
    expect(failing(CreateHeartbeatDto, { ...rest, name: 'Backup' })).toEqual([]);
    expect(failing(CreateHeartbeatDto, { ...rest, name: 'a\u0000b' })).toEqual(['name']);
    expect(failing(UpdateHeartbeatDto, { name: 'a\uD800' })).toEqual(['name']);
  });
});
