import { EventEmitter } from 'events';
import { Logger } from '@nestjs/common';
import { clientIp, httpAccessLog } from './http-access-log.middleware';

function fakeRes(status = 200) {
  const res = new EventEmitter() as any;
  res.statusCode = status;
  res.getHeader = () => undefined;
  return res;
}

describe('httpAccessLog', () => {
  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
  });
  afterEach(() => log.mockRestore());

  it('logs one line on finish, without the query string, with the user id', () => {
    const req: any = {
      method: 'GET',
      originalUrl: '/api/projects?token=secret',
      headers: {
        'x-forwarded-for': '203.0.113.9, 10.0.0.1',
        'user-agent': 'jest',
      },
    };
    const res = fakeRes(200);
    const next = jest.fn();
    httpAccessLog(req, res, next);
    expect(next).toHaveBeenCalled();
    req.user = { id: 7, role: { name: 'admin' } };
    res.emit('finish');
    expect(log).toHaveBeenCalledTimes(1);
    const entry = log.mock.calls[0][0];
    expect(entry).toMatchObject({
      method: 'GET',
      path: '/api/projects',
      status: 200,
      ip: '203.0.113.9',
      userId: 7,
      role: 'admin',
    });
    expect(JSON.stringify(entry)).not.toContain('secret');
  });

  it('records anonymous requests with a null user', () => {
    const req: any = {
      method: 'GET',
      originalUrl: '/api/users/me',
      headers: {},
    };
    const res = fakeRes(401);
    httpAccessLog(req, res, jest.fn());
    res.emit('finish');
    expect(log.mock.calls[0][0]).toMatchObject({ status: 401, userId: null });
  });

  it('skips CORS preflights', () => {
    const req: any = { method: 'OPTIONS', originalUrl: '/api/x', headers: {} };
    const res = fakeRes(204);
    httpAccessLog(req, res, jest.fn());
    res.emit('finish');
    expect(log).not.toHaveBeenCalled();
  });

  it('falls back to the socket ip', () => {
    expect(clientIp({ headers: {}, ip: '1.2.3.4' } as any)).toBe('1.2.3.4');
  });
});
