import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  TestRequest,
  provideHttpClientTesting,
} from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { MemoryStorage } from '../../core/auth/memory-storage';
import { SESSION_KEY, SESSION_STORAGE, Session } from '../../core/auth/session';
import { TicketStatus } from '../../shared/ticket/ticket';
import { AGENTS_URL, AGENT_TICKETS_URL } from './agent-api';
import { AgentRef, AgentTicketResponse } from './agent-ticket';
import { AgentTicketThread } from './agent-ticket-thread';
import { POLL_INTERVAL_MS } from './agent-thread-store';

// The caller is Alice (id 2).
const SESSION: Session = {
  accessToken: 'token',
  expiresAt: '2999-01-01T00:00:00Z',
  user: { id: 2, name: 'Alice Agent', role: 'AGENT' },
};

// Noon UTC: the same calendar date in every zone the tests run in (UTC, UTC+2).
// Assigned to Bob (id 5), not to the caller.
const PRINTER: AgentTicketResponse = {
  id: 42,
  subject: 'Printer broken',
  category: 'POLICY',
  referenceNumber: 'ABC-1',
  status: 'CUSTOMER_REPLIED',
  customer: { id: 100, name: 'Carol Customer', email: 'carol@example.com' },
  assignee: { id: 5, name: 'Bob Agent' },
  createdAt: '2026-10-19T12:00:00Z',
  updatedAt: '2026-10-20T12:00:00Z',
  lastMessageAt: '2026-10-20T12:00:00Z',
  version: 3,
  messages: [
    {
      id: 1,
      body: 'It is broken',
      createdAt: '2026-10-19T12:00:00Z',
      author: { name: 'Carol Customer', role: 'CUSTOMER' },
    },
    {
      id: 2,
      body: 'We are on it',
      createdAt: '2026-10-20T12:00:00Z',
      author: { name: 'Bob Agent', role: 'AGENT' },
    },
  ],
};

const UNASSIGNED: AgentTicketResponse = {
  ...PRINTER,
  status: 'OPEN',
  assignee: null,
  messages: [PRINTER.messages[0]],
};

// UNASSIGNED after Alice replied "Hello": ANSWERED and assigned to her (TR-02, BR-09).
const REPLIED: AgentTicketResponse = {
  ...UNASSIGNED,
  status: 'ANSWERED',
  assignee: { id: 2, name: 'Alice Agent' },
  lastMessageAt: '2026-10-21T12:00:00Z',
  version: 4,
  messages: [
    ...UNASSIGNED.messages,
    {
      id: 3,
      body: 'Hello',
      createdAt: '2026-10-21T12:00:00Z',
      author: { name: 'Alice Agent', role: 'AGENT' },
    },
  ],
};

// Server order, deliberately not alphabetical: the client never sorts (NFR-05).
const AGENTS: AgentRef[] = [
  { id: 9, name: 'Zed Agent' },
  { id: 2, name: 'Alice Agent' },
  { id: 5, name: 'Bob Agent' },
];

const LARGE_ID = '9007199254740993';
const THREAD_URL = `${AGENT_TICKETS_URL}/42`;
const STATUS_URL = `${THREAD_URL}/status`;
const ASSIGNEE_URL = `${THREAD_URL}/assignee`;
const DATA_CHANGED = 'The data was changed by another request. Reload it and try again.';

describe('AgentTicketThread', () => {
  let harness: RouterTestingHarness;
  let httpTesting: HttpTestingController;

  beforeEach(async () => {
    // Every timer is fake before the page can schedule a poll: no real 4 s timer runs.
    vi.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => 'visible',
    });
    const storage = new MemoryStorage();
    storage.setItem(SESSION_KEY, JSON.stringify(SESSION));
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'staff/tickets/:id', component: AgentTicketThread }]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: SESSION_STORAGE, useValue: storage },
      ],
    });
    harness = await RouterTestingHarness.create();
    httpTesting = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    delete (document as { visibilityState?: unknown }).visibilityState;
    vi.useRealTimers();
    httpTesting.verify();
  });

  function root(): HTMLElement {
    return harness.routeNativeElement!;
  }

  function render(): void {
    harness.detectChanges();
  }

  // Answers the agent list (or fails it, or leaves it pending); the ticket request stays pending.
  async function open(
    id = '42',
    agents: AgentRef[] | 'fail' | 'pending' = AGENTS,
  ): Promise<AgentTicketThread> {
    const thread = await harness.navigateByUrl(`/staff/tickets/${id}`, AgentTicketThread);
    if (agents === 'fail') {
      fail(expectAgents(), 500);
    } else if (agents !== 'pending') {
      expectAgents().flush(agents);
    }
    return thread;
  }

  function expectAgents(): TestRequest {
    return httpTesting.expectOne({ method: 'GET', url: AGENTS_URL });
  }

  async function openLoaded(ticket: AgentTicketResponse = PRINTER): Promise<AgentTicketThread> {
    const thread = await open();
    expectGet().flush(ticket);
    render();
    return thread;
  }

  function expectGet(): TestRequest {
    return httpTesting.expectOne({ method: 'GET', url: THREAD_URL });
  }

  function expectPost(): TestRequest {
    return httpTesting.expectOne({ method: 'POST', url: `${THREAD_URL}/messages` });
  }

  function expectNoPost(): void {
    httpTesting.expectNone({ method: 'POST', url: `${THREAD_URL}/messages` });
  }

  // The next poll, answered with the given ticket.
  function poll(ticket: AgentTicketResponse): void {
    vi.advanceTimersByTime(POLL_INTERVAL_MS);
    expectGet().flush(ticket);
    render();
  }

  function fail(req: TestRequest, status: number, detail = `Failure ${status}.`): void {
    req.flush({ status, title: 'Failure', detail }, { status, statusText: 'Failure' });
    render();
  }

  // Helpers return null for a missing element, so a test fails on its assertion, not a TypeError.
  function text(selector: string): string | null {
    return root().querySelector(selector)?.textContent?.trim() ?? null;
  }

  function spinner(): Element | null {
    return root().querySelector('mat-progress-spinner');
  }

  function textarea(): HTMLTextAreaElement | null {
    return root().querySelector('textarea');
  }

  function sendButton(): HTMLButtonElement | null {
    return root().querySelector<HTMLButtonElement>('button[type=submit]');
  }

  function type(value: string): void {
    const input = textarea()!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    render();
  }

  function blur(): void {
    textarea()!.dispatchEvent(new Event('blur'));
    render();
  }

  // Submits through the form, as a user does: unlike send(), this marks the form submitted.
  function clickSend(): void {
    sendButton()!.click();
    render();
  }

  // Material's error state of the field: the class colors the label red, aria-invalid is what
  // assistive technology reads. Both follow MatInput.errorState.
  function expectNoErrorState(): void {
    expect(root().querySelector('mat-form-field')?.classList).not.toContain(
      'mat-form-field-invalid',
    );
    expect(textarea()?.getAttribute('aria-invalid')).toBe('false');
  }

  // Types and sends a message, leaving the POST pending.
  function post(thread: AgentTicketThread, value = 'Hello'): TestRequest {
    type(value);
    thread.send();
    return expectPost();
  }

  function expectStatusPut(): TestRequest {
    return httpTesting.expectOne({ method: 'PUT', url: STATUS_URL });
  }

  function expectAssignPut(): TestRequest {
    return httpTesting.expectOne({ method: 'PUT', url: ASSIGNEE_URL });
  }

  function statusButton(): HTMLButtonElement | null {
    return root().querySelector<HTMLButtonElement>('button.status-action');
  }

  function clickStatus(): void {
    statusButton()?.click();
    render();
  }

  function assigneeSelect(): HTMLElement | null {
    return root().querySelector<HTMLElement>('mat-select');
  }

  // null when the select is missing, so a test fails on its assertion.
  function selectDisabled(): boolean | null {
    const select = assigneeSelect();
    return select === null ? null : select.getAttribute('aria-disabled') === 'true';
  }

  // mat-select applies the initial value in a microtask once its options exist (select.ts
  // _initializeSelection), so the trigger shows it only after that and another render.
  async function settle(): Promise<void> {
    await Promise.resolve();
    render();
  }

  // The value shown in the select's trigger; empty when nothing is selected.
  function selectText(): string | null {
    return text('mat-select .mat-mdc-select-value');
  }

  // The real mat-select: open it with a click and read the options from the overlay.
  function openAssignee(): HTMLElement[] {
    root().querySelector<HTMLElement>('.mat-mdc-select-trigger')?.click();
    render();
    const overlay = document.querySelector('.cdk-overlay-container');
    return [...(overlay?.querySelectorAll<HTMLElement>('mat-option') ?? [])];
  }

  function optionTexts(options: HTMLElement[]): string[] {
    return options.map((option) => option.textContent?.trim() ?? '');
  }

  // Returns whether the option was found, so a test asserts it instead of failing on a TypeError.
  function chooseAssignee(label: string): boolean {
    const option = openAssignee().find((o) => o.textContent?.trim() === label);
    option?.click();
    render();
    return option !== undefined;
  }

  const ZED_ASSIGNED: AgentTicketResponse = {
    ...PRINTER,
    assignee: { id: 9, name: 'Zed Agent' },
    version: 4,
  };

  describe('states', () => {
    it('shows the Loading conversation spinner until the first response', async () => {
      await open();
      render();
      expect(spinner()?.getAttribute('aria-label')).toBe('Loading conversation');
      expect(textarea()).toBeNull();

      expectGet().flush(PRINTER);
      render();
      expect(spinner()).toBeNull();
      expect(text('h1')).toBe('Printer broken');
    });

    it('a first-load 5xx shows the detail and Retry', async () => {
      await open();
      fail(expectGet(), 500, 'Database is down.');
      expect(text('[role=alert]')).toBe('Database is down.');
      expect(textarea()).toBeNull();

      const retry = [...root().querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === 'Retry',
      );
      expect(retry).toBeDefined();
      retry?.click();
      render();
      expect(spinner()).not.toBeNull();
      expectGet().flush(PRINTER);
      render();
      expect(text('h1')).toBe('Printer broken');
    });

    it('not found links back to the queue and shows no composer', async () => {
      await open();
      fail(expectGet(), 404);

      expect(text('h1')).toBe('Ticket not found');
      const link = root().querySelector('a');
      expect(link?.textContent?.trim()).toBe('Back to the queue');
      expect(link?.getAttribute('href')).toBe('/staff');
      expect(textarea()).toBeNull();
    });

    it('a poll in flight shows no spinner', async () => {
      await openLoaded();
      vi.advanceTimersByTime(POLL_INTERVAL_MS);
      const req = expectGet();
      render();

      expect(spinner()).toBeNull();
      expect(text('h1')).toBe('Printer broken');
      req.flush(PRINTER);
    });

    it('shows Cannot refresh the conversation after a failed refresh', async () => {
      await openLoaded();
      expect(text('.note')).toBeNull();

      vi.advanceTimersByTime(POLL_INTERVAL_MS);
      fail(expectGet(), 503);
      expect(text('[role=status]')).toBe('Cannot refresh the conversation');
      expect(text('h1')).toBe('Printer broken');
    });

    it(`requests the exact id ${LARGE_ID} from the route`, async () => {
      await open(LARGE_ID);
      // A conversion to a number would request ...992.
      httpTesting
        .expectOne({ method: 'GET', url: `${AGENT_TICKETS_URL}/${LARGE_ID}` })
        .flush(PRINTER);
    });
  });

  describe('header', () => {
    it('shows subject, status, category, Ref. and date', async () => {
      await openLoaded();

      expect(text('h1')).toBe('Printer broken');
      expect(text('.status')).toBe('Customer replied');
      expect(text('.category')).toBe('Policy');
      expect(text('.reference')).toBe('Ref. ABC-1');
      // The date only: the hour depends on the machine time zone.
      expect(text('.created')).toContain('Oct 19, 2026');
    });

    it("shows the customer's name as a link to their tickets and the email", async () => {
      await openLoaded();

      const link = root().querySelector('header .customer a');
      expect(link?.textContent?.trim()).toBe('Carol Customer');
      expect(link?.getAttribute('href')).toBe('/staff/customers/100');
      expect(text('header .customer .email')).toBe('carol@example.com');
    });

    it('shows Unassigned for a null assignee', async () => {
      await openLoaded(UNASSIGNED);
      expect(text('.assignee')).toBe('Unassigned');
    });

    it('marks only the caller as the assignee with (you)', async () => {
      await openLoaded({ ...PRINTER, assignee: { id: 2, name: 'Alice Agent' } });
      expect(text('.assignee')).toBe('Assigned to Alice Agent (you)');

      poll(PRINTER);
      expect(text('.assignee')).toBe('Assigned to Bob Agent');
    });

    it('shows no Ref. for a null reference number', async () => {
      await openLoaded({ ...PRINTER, referenceNumber: null });

      expect(root().querySelector('.reference')).toBeNull();
      expect(text('header')).not.toContain('Ref.');
      expect(text('header')).not.toContain('null');
    });

    it('shows the new status and assignee after a reply to an unassigned ticket', async () => {
      const thread = await openLoaded(UNASSIGNED);
      expect(text('.status')).toBe('Open');
      expect(text('.assignee')).toBe('Unassigned');

      post(thread).flush(REPLIED);
      render();
      expect(text('.status')).toBe('Answered');
      expect(text('.assignee')).toBe('Assigned to Alice Agent (you)');
      expect(root().querySelectorAll('.message').length).toBe(2);
    });
  });

  describe('messages', () => {
    it('labels messages with the author name and role in server order', async () => {
      // Not chronological, to show that the client does not sort.
      const [customer, agent] = PRINTER.messages;
      await openLoaded({ ...PRINTER, messages: [agent, customer] });

      const items = [...root().querySelectorAll('.message')];
      expect(items.map((item) => item.querySelector('.author')?.textContent?.trim())).toEqual([
        'Bob Agent · Agent',
        'Carol Customer · Customer',
      ]);
      expect(items.map((item) => item.querySelector('.body')?.textContent)).toEqual([
        'We are on it',
        'It is broken',
      ]);
      expect(items[0].classList).toContain('agent');
      expect(items[1].classList).toContain('customer');
      expect(items[0].textContent).toContain('Oct 20, 2026');
    });

    it('marks no message as You, also for the caller', async () => {
      await openLoaded(REPLIED);

      expect(text('.message:last-child .author')).toBe('Alice Agent · Agent');
      // Case-sensitive: the header's "(you)" is the assignee, not a message mark.
      expect(root().textContent).not.toContain('You');
    });

    it('renders <b>x</b> as text', async () => {
      await openLoaded({
        ...PRINTER,
        messages: [{ ...PRINTER.messages[0], body: '<b>x</b>' }],
      });

      const body = root().querySelector('.message .body');
      expect(body?.textContent).toBe('<b>x</b>');
      expect(body?.querySelector('b')).toBeNull();
    });
  });

  describe('composer', () => {
    it('sends the typed body', async () => {
      const thread = await openLoaded();
      const req = post(thread, '  Hello  ');

      expect(req.request.body).toEqual({ body: '  Hello  ' });
      req.flush(REPLIED);
    });

    it('a double submit sends one request', async () => {
      const thread = await openLoaded();
      type('Hello');
      // Direct calls, not clicks: the disabled button would hide a missing guard.
      thread.send();
      thread.send();
      expectPost().flush(REPLIED);
    });

    it('a successful post clears the text', async () => {
      const thread = await openLoaded();
      post(thread).flush(REPLIED);
      render();

      expect(textarea()?.value).toBe('');
      expect(text('.count')).toBe('0 / 4000');
    });

    it('a stale successful post still clears the text', async () => {
      const thread = await openLoaded();
      const req = post(thread);
      vi.advanceTimersByTime(POLL_INTERVAL_MS); // this poll starts after the post
      expectGet().flush(PRINTER);

      req.flush(REPLIED);
      render();
      expect(text('.status')).toBe('Customer replied'); // the stale thread was not applied
      expect(textarea()?.value).toBe('');
    });

    it('a post error keeps the text and shows the detail', async () => {
      const thread = await openLoaded();
      fail(post(thread), 500);

      expect(textarea()?.value).toBe('Hello');
      expect(text('.post-error')).toBe('Failure 500.');
    });

    it('a server 400 shows its detail under the composer', async () => {
      const thread = await openLoaded();
      // NUL is not checked on the client (ADR-015 §5); the server rejects it.
      fail(post(thread, 'a\u0000b'), 400, 'Validation failed.');

      expect(text('.post-error')).toBe('Validation failed.');
      expect(text('h1')).toBe('Printer broken');
    });

    it('editing the text clears the post error', async () => {
      const thread = await openLoaded();
      fail(post(thread), 500);
      expect(text('.post-error')).toBe('Failure 500.');

      type('Hello!');
      expect(text('.post-error')).toBeNull();
    });

    it('a 409 shows the detail, keeps the text and reloads the ticket', async () => {
      const thread = await openLoaded();
      fail(post(thread), 409, 'The ticket is closed.');

      expect(text('.post-error')).toBe('The ticket is closed.');
      expect(textarea()?.value).toBe('Hello');
      expectGet().flush({ ...PRINTER, status: 'CLOSED' });
      render();
      expect(text('.status')).toBe('Closed');
      expect(textarea()?.value).toBe('Hello');
    });

    it('a post 401 keeps the text and shows no detail', async () => {
      const thread = await openLoaded();
      fail(post(thread), 401);

      expect(textarea()?.value).toBe('Hello');
      expect(root().querySelector('[role=alert]')).toBeNull();
    });

    it('shows 0 / 4000 before input and the typed length after', async () => {
      await openLoaded();
      expect(text('.count')).toBe('0 / 4000');

      type('Hello');
      expect(text('.count')).toBe('5 / 4000');
    });

    it('4000 characters can be sent, 4001 cannot', async () => {
      const thread = await openLoaded();
      type('a'.repeat(4001));
      expect(sendButton()?.disabled).toBe(true);
      thread.send();
      expectNoPost();

      type('a'.repeat(4000));
      expect(sendButton()?.disabled).toBe(false);
      thread.send();
      expectPost().flush(REPLIED);
    });

    it('4000 characters plus a trailing space cannot be sent', async () => {
      const thread = await openLoaded();
      type('a'.repeat(4000) + ' ');

      expect(sendButton()?.disabled).toBe(true);
      thread.send();
      expectNoPost();
    });

    it('a body of only U+00A0 is valid and is sent', async () => {
      const thread = await openLoaded();
      type(' ');

      expect(sendButton()?.disabled).toBe(false);
      thread.send();
      const req = expectPost();
      expect(req.request.body).toEqual({ body: ' ' });
      req.flush(REPLIED);
    });

    for (const [name, value] of [
      ['U+001C', '\u001C'],
      ['spaces, tabs and newlines', ' \t\n \r\n'],
    ]) {
      it(`a body of only ${name} is invalid`, async () => {
        const thread = await openLoaded();
        type(value);

        expect(sendButton()?.disabled).toBe(true);
        thread.send();
        expectNoPost();
      });
    }

    describe('error state (ADR-015 §6)', () => {
      it('an empty field is not in the error state after blur', async () => {
        await openLoaded();
        blur();

        expectNoErrorState();
        expect(sendButton()?.disabled).toBe(true);
      });

      it('the field is not in the error state after Send clears the text', async () => {
        await openLoaded();
        type('test');
        clickSend();
        expectPost().flush(REPLIED);
        render();

        expect(root().querySelector('form')?.classList).toContain('ng-submitted');
        expect(textarea()?.value).toBe('');
        expectNoErrorState();
        expect(sendButton()?.disabled).toBe(true);
      });

      it('over 4000 characters is not in the error state and Send is disabled', async () => {
        await openLoaded();
        type('a'.repeat(4001));
        blur();

        expectNoErrorState();
        expect(sendButton()?.disabled).toBe(true);
        expect(text('.count')).toBe('4001 / 4000');
      });

      for (const status of [400, 500]) {
        it(`a server ${status} detail is still shown under the composer`, async () => {
          await openLoaded();
          type('Hello');
          clickSend();
          fail(expectPost(), status, `Server said ${status}.`);

          expect(text('.post-error')).toBe(`Server said ${status}.`);
          expect(root().querySelector('.post-error')?.getAttribute('role')).toBe('alert');
        });
      }
    });
  });

  describe('CLOSED', () => {
    it('disables Send with valid text and shows the closed hint', async () => {
      await openLoaded({ ...PRINTER, status: 'CLOSED' });
      type('Hello');

      // The disabled button is the only guard (ADR-016 §3); a racing post gets a 409.
      expect(sendButton()?.disabled).toBe(true);
      expect(textarea()?.disabled).toBe(false);
      expect(text('.closed')).toBe('This ticket is closed. Reopen it to reply.');
    });

    for (const status of ['OPEN', 'ANSWERED', 'CUSTOMER_REPLIED'] satisfies TicketStatus[]) {
      it(`enables Send with valid text and shows no closed hint for ${status}`, async () => {
        await openLoaded({ ...PRINTER, status });
        type('Hello');

        expect(sendButton()?.disabled).toBe(false);
        expect(root().querySelector('.closed')).toBeNull();
      });
    }

    it('a poll that brings CLOSED keeps the typed text and disables Send', async () => {
      await openLoaded();
      type('Draft reply');
      expect(sendButton()?.disabled).toBe(false);

      poll({ ...PRINTER, status: 'CLOSED' });
      expect(text('.status')).toBe('Closed');
      expect(textarea()?.value).toBe('Draft reply');
      expect(sendButton()?.disabled).toBe(true);
    });

    it('a poll that brings OPEN again enables Send', async () => {
      await openLoaded({ ...PRINTER, status: 'CLOSED' });
      type('Draft reply');
      expect(sendButton()?.disabled).toBe(true);

      poll({ ...PRINTER, status: 'OPEN' });
      expect(textarea()?.value).toBe('Draft reply');
      expect(sendButton()?.disabled).toBe(false);
      expect(root().querySelector('.closed')).toBeNull();
    });
  });

  describe('status button (ADR-016 §4)', () => {
    for (const [status, label] of [
      ['OPEN', 'Close ticket'],
      ['ANSWERED', 'Close ticket'],
      ['CUSTOMER_REPLIED', 'Close ticket'],
      ['CLOSED', 'Reopen ticket'],
    ] satisfies [TicketStatus, string][]) {
      it(`reads ${label} for ${status}`, async () => {
        await openLoaded({ ...PRINTER, status });
        expect(text('button.status-action')).toBe(label);
      });
    }

    it('Close ticket sends CLOSED with the applied version', async () => {
      await openLoaded({ ...PRINTER, status: 'OPEN' });
      clickStatus();

      const req = expectStatusPut();
      expect(req.request.body).toStrictEqual({ status: 'CLOSED', version: 3 });
      req.flush({ ...PRINTER, status: 'CLOSED', version: 4 });
      render();
      expect(text('.status')).toBe('Closed');
      expect(text('button.status-action')).toBe('Reopen ticket');
    });

    it('Reopen ticket sends OPEN with the applied version', async () => {
      await openLoaded({ ...PRINTER, status: 'CLOSED' });
      clickStatus();

      const req = expectStatusPut();
      expect(req.request.body).toStrictEqual({ status: 'OPEN', version: 3 });
      req.flush({ ...PRINTER, status: 'OPEN', version: 4 });
    });

    it('after a successful reopen the header shows Open and Send is enabled', async () => {
      await openLoaded({ ...PRINTER, status: 'CLOSED' });
      type('Hello');
      expect(sendButton()?.disabled).toBe(true);

      clickStatus();
      expectStatusPut().flush({ ...PRINTER, status: 'OPEN', version: 4 });
      render();
      expect(text('.status')).toBe('Open');
      expect(sendButton()?.disabled).toBe(false);
      expect(root().querySelector('.closed')).toBeNull();
    });
  });

  describe('assignee select (ADR-016 §4)', () => {
    it('lists the agents in server order with (you) only on the caller', async () => {
      await openLoaded();
      expect(optionTexts(openAssignee())).toEqual(['Zed Agent', 'Alice Agent (you)', 'Bob Agent']);
    });

    it('selects the applied assignee', async () => {
      await openLoaded();
      await settle();
      expect(selectText()).toBe('Bob Agent');

      const selected = openAssignee().filter((o) => o.getAttribute('aria-selected') === 'true');
      expect(optionTexts(selected)).toEqual(['Bob Agent']);
    });

    it('selects nothing for an unassigned ticket', async () => {
      await openLoaded(UNASSIGNED);
      await settle();
      expect(selectText()).toBe('');
      expect(assigneeSelect()?.classList).toContain('mat-mdc-select-empty');

      const selected = openAssignee().filter((o) => o.getAttribute('aria-selected') === 'true');
      expect(selected.length).toBe(0);
    });

    it('adds an option for an assignee missing from the list, last (Q3)', async () => {
      await openLoaded({ ...PRINTER, assignee: { id: 77, name: 'Mia Agent' } });
      await settle();
      expect(selectText()).toBe('Mia Agent');

      expect(optionTexts(openAssignee())).toEqual([
        'Zed Agent',
        'Alice Agent (you)',
        'Bob Agent',
        'Mia Agent',
      ]);
    });

    it('choosing an agent sends their id with the applied version', async () => {
      await openLoaded();
      expect(chooseAssignee('Zed Agent')).toBe(true);

      const req = expectAssignPut();
      expect(req.request.body).toStrictEqual({ assigneeId: 9, version: 3 });
      req.flush(ZED_ASSIGNED);
      render();
      expect(text('.assignee')).toBe('Assigned to Zed Agent');
      expect(selectText()).toBe('Zed Agent');
    });

    // Pins library behavior: mat-select emits nothing for the selected option.
    it('choosing the selected option sends nothing', async () => {
      await openLoaded();
      expect(chooseAssignee('Bob Agent')).toBe(true);
      httpTesting.expectNone({ method: 'PUT', url: ASSIGNEE_URL });
    });

    // The reload brings the same assignee (Bob, id 5), so the [value] binding never changes and
    // only the page can reset the select. A different assignee would let the binding hide a
    // missing reset.
    it('after a 409 shows the applied assignee, the detail, and reloads', async () => {
      await openLoaded();
      await settle();
      expect(selectText()).toBe('Bob Agent');
      expect(chooseAssignee('Zed Agent')).toBe(true);
      fail(expectAssignPut(), 409, DATA_CHANGED);

      expect(selectText()).toBe('Bob Agent');
      expect(text('.action-error')).toBe(DATA_CHANGED);
      expectGet().flush(PRINTER);
      render();
      expect(selectText()).toBe('Bob Agent');
      expect(text('.assignee')).toBe('Assigned to Bob Agent');
    });

    it('after a 5xx shows the applied assignee', async () => {
      await openLoaded();
      await settle();
      expect(selectText()).toBe('Bob Agent');
      expect(chooseAssignee('Zed Agent')).toBe(true);
      fail(expectAssignPut(), 500);

      expect(selectText()).toBe('Bob Agent');
      expect(text('.action-error')).toBe('Failure 500.');
    });

    it('after a stale success shows the applied assignee', async () => {
      await openLoaded();
      await settle();
      expect(selectText()).toBe('Bob Agent');
      expect(chooseAssignee('Zed Agent')).toBe(true);
      const req = expectAssignPut();
      vi.advanceTimersByTime(POLL_INTERVAL_MS); // this poll starts after the assignment
      expectGet().flush(PRINTER);

      req.flush(ZED_ASSIGNED);
      render();
      expect(text('.assignee')).toBe('Assigned to Bob Agent'); // not applied
      expect(selectText()).toBe('Bob Agent');
    });

    it('an agent list error disables the select; the status button still works', async () => {
      await open('42', 'fail');
      expectGet().flush(PRINTER);
      render();

      expect(selectDisabled()).toBe(true);
      expect(text('.agents-note')).toBe('Cannot load agents');
      expect(statusButton()?.disabled).toBe(false);
      clickStatus();
      expectStatusPut().flush({ ...PRINTER, status: 'CLOSED', version: 4 });
    });

    it('loads the agent list once, alongside the first ticket request', async () => {
      await open('42', 'pending');
      const agents = expectAgents();
      expectGet().flush(PRINTER);
      agents.flush(AGENTS);
      render();

      poll(PRINTER);
      httpTesting.expectNone({ method: 'GET', url: AGENTS_URL });
    });

    it('is enabled before the agent list answers (Q4)', async () => {
      await open('42', 'pending');
      const agents = expectAgents();
      expectGet().flush(PRINTER);
      render();
      type('Hello');

      expect(selectDisabled()).toBe(false);
      expect(statusButton()?.disabled).toBe(false);
      expect(sendButton()?.disabled).toBe(false);
      agents.flush(AGENTS);
    });
  });

  describe('one change at a time (ADR-016 §4)', () => {
    it('while a post is pending the status button and the select are disabled', async () => {
      const thread = await openLoaded();
      const req = post(thread);
      render();

      expect(statusButton()?.disabled).toBe(true);
      expect(selectDisabled()).toBe(true);
      expect(textarea()?.disabled).toBe(false);
      req.flush(REPLIED);
    });

    it('while a status change is pending Send and the select are disabled', async () => {
      await openLoaded();
      type('Hello');
      clickStatus();

      expect(sendButton()?.disabled).toBe(true);
      expect(selectDisabled()).toBe(true);
      expect(textarea()?.disabled).toBe(false);
      expectStatusPut().flush({ ...PRINTER, status: 'CLOSED', version: 4 });
    });

    it('while an assignment is pending Send, the status button and the select are disabled', async () => {
      await openLoaded();
      type('Hello');
      expect(chooseAssignee('Zed Agent')).toBe(true);

      expect(sendButton()?.disabled).toBe(true);
      expect(statusButton()?.disabled).toBe(true);
      expect(selectDisabled()).toBe(true);
      expect(textarea()?.disabled).toBe(false);
      expectAssignPut().flush(ZED_ASSIGNED);
    });

    it('a pending assignment shows the choice, then the applied assignee (Q1)', async () => {
      await openLoaded();
      expect(chooseAssignee('Zed Agent')).toBe(true);
      const req = expectAssignPut();

      expect(selectDisabled()).toBe(true);
      expect(selectText()).toBe('Zed Agent');
      req.flush(ZED_ASSIGNED);
      render();
      expect(selectDisabled()).toBe(false);
      expect(selectText()).toBe('Zed Agent');
      expect(text('.assignee')).toBe('Assigned to Zed Agent');
    });

    it('after a status change 409 the controls are enabled before the reload answers (Q2)', async () => {
      await openLoaded();
      type('Hello');
      clickStatus();
      fail(expectStatusPut(), 409, DATA_CHANGED);

      const reload = expectGet();
      expect(sendButton()?.disabled).toBe(false);
      expect(statusButton()?.disabled).toBe(false);
      expect(selectDisabled()).toBe(false);
      reload.flush(PRINTER);
    });

    it('after an assignment 409 the controls are enabled before the reload answers (Q2)', async () => {
      await openLoaded();
      type('Hello');
      expect(chooseAssignee('Zed Agent')).toBe(true);
      fail(expectAssignPut(), 409, DATA_CHANGED);

      const reload = expectGet();
      expect(sendButton()?.disabled).toBe(false);
      expect(statusButton()?.disabled).toBe(false);
      expect(selectDisabled()).toBe(false);
      reload.flush(PRINTER);
    });

    // Direct calls, not clicks: the disabled controls would hide a missing guard.
    it('a double status change sends one request', async () => {
      const thread = await openLoaded();
      thread.changeStatus();
      thread.changeStatus();

      const reqs = httpTesting.match({ method: 'PUT', url: STATUS_URL });
      expect(reqs.length).toBe(1);
      reqs.forEach((req) => req.flush({ ...PRINTER, status: 'CLOSED', version: 4 }));
    });

    it('a double assignment sends one request', async () => {
      const thread = await openLoaded();
      thread.assign(9);
      thread.assign(9);

      const reqs = httpTesting.match({ method: 'PUT', url: ASSIGNEE_URL });
      expect(reqs.length).toBe(1);
      reqs.forEach((req) => req.flush(ZED_ASSIGNED));
    });
  });

  describe('action errors (ADR-016 §4)', () => {
    it('shows the detail next to the controls until the next action starts', async () => {
      await openLoaded();
      clickStatus();
      fail(expectStatusPut(), 500, 'Status failed.');

      expect(text('.action-error')).toBe('Status failed.');
      expect(root().querySelector('.action-error')?.getAttribute('role')).toBe('alert');
      poll(PRINTER);
      expect(text('.action-error')).toBe('Status failed.');

      clickStatus();
      expect(text('.action-error')).toBeNull();
      expectStatusPut().flush({ ...PRINTER, status: 'CLOSED', version: 4 });
    });

    it('a 401 shows nothing', async () => {
      await openLoaded();
      clickStatus();
      fail(expectStatusPut(), 401);

      expect(root().querySelector('[role=alert]')).toBeNull();
    });

    it('a post error is shown under the composer, not next to the controls', async () => {
      const thread = await openLoaded();
      fail(post(thread), 500);

      expect(text('.post-error')).toBe('Failure 500.');
      expect(text('.action-error')).toBeNull();
    });
  });
});
