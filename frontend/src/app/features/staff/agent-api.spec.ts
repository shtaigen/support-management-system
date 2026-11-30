import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { MemoryStorage } from '../../core/auth/memory-storage';
import { SESSION_STORAGE } from '../../core/auth/session';
import { AGENTS_URL, AGENT_CUSTOMERS_URL, AGENT_TICKETS_URL, AgentApi } from './agent-api';
import { AgentTicketFilter } from './agent-ticket';

describe('AgentApi', () => {
  let api: AgentApi;
  let httpTesting: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SESSION_STORAGE, useValue: new MemoryStorage() },
      ],
    });
    api = TestBed.inject(AgentApi);
    httpTesting = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    httpTesting.verify();
  });

  // urlWithParams shows the order and the repetition of the parameters (ADR-016 Tests).
  function expectTickets(filter: AgentTicketFilter): string {
    api.tickets(filter).subscribe();
    const req = httpTesting.expectOne((r) => r.method === 'GET' && r.url === AGENT_TICKETS_URL);
    req.flush([]);
    return req.request.urlWithParams;
  }

  it('lists tickets without parameters for an empty status list', () => {
    expect(expectTickets({ statuses: [] })).toBe('/api/agent/tickets');
  });

  it('sends one status parameter per value in the given order', () => {
    expect(expectTickets({ statuses: ['OPEN', 'ANSWERED', 'CUSTOMER_REPLIED'] })).toBe(
      '/api/agent/tickets?status=OPEN&status=ANSWERED&status=CUSTOMER_REPLIED',
    );
  });

  it('sends no unassigned parameter when it is false', () => {
    expect(expectTickets({ statuses: [], unassigned: false })).toBe('/api/agent/tickets');
  });

  it('sends no unassigned parameter when it is absent', () => {
    expect(expectTickets({ statuses: ['OPEN'] })).toBe('/api/agent/tickets?status=OPEN');
  });

  it('sends unassigned=true when it is true', () => {
    expect(expectTickets({ statuses: [], unassigned: true })).toBe(
      '/api/agent/tickets?unassigned=true',
    );
  });

  it('sends the assignee id', () => {
    expect(expectTickets({ statuses: [], assigneeId: 5 })).toBe('/api/agent/tickets?assigneeId=5');
  });

  it('sends a customer id beyond Number.MAX_SAFE_INTEGER unchanged', () => {
    // A conversion to a number would send ...992.
    expect(expectTickets({ statuses: [], customerId: '9007199254740993' })).toBe(
      '/api/agent/tickets?customerId=9007199254740993',
    );
  });

  // A conversion to a number would send ...992.
  it('gets a ticket by an id beyond Number.MAX_SAFE_INTEGER unchanged', () => {
    api.ticket('9007199254740993').subscribe();
    httpTesting
      .expectOne({ method: 'GET', url: '/api/agent/tickets/9007199254740993' })
      .flush(null);
  });

  it('posts exactly { body } to an id beyond Number.MAX_SAFE_INTEGER unchanged', () => {
    api.postMessage('9007199254740993', '  Hi  ').subscribe();
    const req = httpTesting.expectOne({
      method: 'POST',
      url: '/api/agent/tickets/9007199254740993/messages',
    });
    expect(req.request.body).toStrictEqual({ body: '  Hi  ' });
    req.flush(null);
  });

  it('encodes a URL-unsafe ticket id', () => {
    api.ticket('a/b?c').subscribe();
    httpTesting.expectOne({ method: 'GET', url: '/api/agent/tickets/a%2Fb%3Fc' }).flush(null);
  });

  it('encodes a URL-unsafe ticket id when posting', () => {
    api.postMessage('a/b?c', 'Hi').subscribe();
    httpTesting
      .expectOne({ method: 'POST', url: '/api/agent/tickets/a%2Fb%3Fc/messages' })
      .flush(null);
  });

  it('changes the status with exactly { status, version } for an id beyond Number.MAX_SAFE_INTEGER', () => {
    api.changeStatus('9007199254740993', 'CLOSED', 3).subscribe();
    // A conversion to a number would send ...992. Every PUT is matched and flushed, so a wrong URL
    // fails this assertion and leaves no open request behind.
    const reqs = httpTesting.match((r) => r.method === 'PUT');
    expect(reqs.map((r) => r.request.url)).toEqual(['/api/agent/tickets/9007199254740993/status']);
    expect(reqs[0]?.request.body).toStrictEqual({ status: 'CLOSED', version: 3 });
    reqs.forEach((r) => r.flush(null));
  });

  it('assigns with exactly { assigneeId, version } for an id beyond Number.MAX_SAFE_INTEGER', () => {
    api.assign('9007199254740993', 5, 3).subscribe();
    // A conversion to a number would send ...992; see the status case.
    const reqs = httpTesting.match((r) => r.method === 'PUT');
    expect(reqs.map((r) => r.request.url)).toEqual([
      '/api/agent/tickets/9007199254740993/assignee',
    ]);
    expect(reqs[0]?.request.body).toStrictEqual({ assigneeId: 5, version: 3 });
    reqs.forEach((r) => r.flush(null));
  });

  it('encodes a URL-unsafe ticket id when changing the status', () => {
    api.changeStatus('a/b?c', 'OPEN', 1).subscribe();
    const reqs = httpTesting.match((r) => r.method === 'PUT');
    expect(reqs.map((r) => r.request.url)).toEqual(['/api/agent/tickets/a%2Fb%3Fc/status']);
    reqs.forEach((r) => r.flush(null));
  });

  it('encodes a URL-unsafe ticket id when assigning', () => {
    api.assign('a/b?c', 5, 1).subscribe();
    const reqs = httpTesting.match((r) => r.method === 'PUT');
    expect(reqs.map((r) => r.request.url)).toEqual(['/api/agent/tickets/a%2Fb%3Fc/assignee']);
    reqs.forEach((r) => r.flush(null));
  });

  it('lists customers', () => {
    api.customers().subscribe();
    httpTesting.expectOne({ method: 'GET', url: AGENT_CUSTOMERS_URL }).flush([]);
    expect(AGENT_CUSTOMERS_URL).toBe('/api/agent/customers');
  });

  it('lists agents', () => {
    api.agents().subscribe();
    httpTesting.expectOne({ method: 'GET', url: AGENTS_URL }).flush([]);
    expect(AGENTS_URL).toBe('/api/agent/agents');
  });
});
