# Architecture decisions

Short ADR-style records: context, decision, reasons, alternatives.
Status: Accepted (in the code) or Planned (agreed, not implemented yet).

## ADR-001: Monorepo
Status: Accepted

- Context: one developer; backend and frontend change together; reviewers get one link.
- Decision: one repository with `backend/`, `frontend/`, `docker-compose.yml`, `docs/` and a root `CLAUDE.md`.
- Why: one history shows a feature going through both layers; one place for AI rules and CI; path filters keep CI jobs independent.
- Alternatives: two repositories. Cleaner ownership in a larger team, but cross-cutting changes need two PRs.

## ADR-002: Spring Boot 4 on Java 21
Status: Accepted

- Decision: Spring Boot 4.1 (Spring Framework 7), Java 21 LTS.
- Why: Boot 3.x is out of open-source support; a new project starts on the current line. Java 21 is LTS with records, pattern matching and virtual threads.
- Alternatives: Boot 3.x matches many existing enterprise codebases, but would start the project on an unsupported line.

## ADR-003: Flyway owns the schema, Hibernate only validates
Status: Accepted

- Decision: every schema change is a versioned Flyway migration; `ddl-auto: validate`; applied migrations are never edited.
- Why: the schema is reviewable and reproducible; the app fails fast at startup if entities and tables drift apart.
- Alternatives: `ddl-auto: update`. Fast to start, unpredictable in production, no history.

## ADR-004: varchar + CHECK instead of Postgres enums
Status: Accepted

- Decision: enum-like columns (role, status) are `varchar` with a `CHECK (... IN (...))` constraint, mapped with `@Enumerated(EnumType.STRING)`.
- Why: adding or removing a value is an ordinary constraint change in a migration; native enums need `ALTER TYPE` and cannot drop values easily.
- Alternatives: native Postgres enum; lookup table with a foreign key.

## ADR-005: Emails stored lowercase
Status: Accepted

- Decision: a `CHECK` constraint requires lowercase emails, plus a `UNIQUE` constraint. The application lowercases with `Locale.ROOT` before saving and looking up.
- Why: case-insensitive uniqueness without `citext` or a functional index; `Locale.ROOT` avoids locale-dependent case mapping (for example the Turkish dotless i).
- Alternatives: `citext` extension; unique index on `lower(email)`.

## ADR-006: Optimistic locking on tickets
Status: Accepted

- Context: two agents may change the status or the assignee of the same ticket at the same time, or an agent may act on a ticket view that is already stale.
- Decision: `tickets.version` column mapped with `@Version`; a conflicting update fails and the API returns 409.
- Client version (FR-11, FR-12): the request carries the version from the agent's FR-09 view. The service compares it with the loaded ticket's version before calling the domain method and, when they differ, throws `ObjectOptimisticLockingFailureException(Ticket.class, id)`, so the client gets the same 409 with the same detail (ADR-008). `@Version` alone compares with the version read in the same transaction, so it cannot detect a stale view.
- Two layers: the explicit comparison catches a stale view; `@Version` at flush catches a change committed between the comparison and the flush.
- Messages (FR-06, FR-10) carry no version: a reply is not a decision based on the ticket's state, so only the second layer applies.
- Why: no silent lost updates and no database locks held while a user is thinking.
- Alternatives: pessimistic locking (`SELECT ... FOR UPDATE`): safe but holds locks and scales worse; last write wins: simple but loses data; the version in an `If-Match` header with an `ETag` response header: standard HTTP conditional requests, but more work in the client and in the error mapping; merging a detached entity that carries the client version: copies every field from the request and hides what changed.

## ADR-007: open-in-view disabled
Status: Accepted

- Decision: `spring.jpa.open-in-view: false`.
- Why: no lazy loading during JSON serialization and no hidden queries outside transactions; services must fetch what the response needs (fetch joins, entity graphs, projections).

## ADR-008: Backend structure
Status: Accepted

- Package by feature: `user/`, `ticket/`, `auth/`, plus `common/` for cross-cutting code (exception handling, clock). There is no `message/` package: `Message` belongs to the `Ticket` aggregate and is never changed on its own.
- `Ticket` is the aggregate root. Every message, from either role, is added through `Ticket.postMessage(...)`, which applies the status rules, auto-assignment, body validation and authorship in one place (BR-17, NFR-08). Manual status changes and assignment are also `Ticket` methods. The domain rules are plain unit tests.
- Controllers are split by role, not by entity: each role has its own controller and DTOs under its URL zone (ADR-009), so customer DTOs never contain the assignee.
- DTOs are Java records; entities never leave the service layer; mapping is written by hand (no MapStruct).
- Errors: one `@RestControllerAdvice` (`common/ApiExceptionHandler`) returns `ProblemDetail` for every error (NFR-03). Rejected values never appear in a response.
  - An API error with a fixed status (404, 409, 401 on login) extends `ErrorResponseException` and needs no new handler. Exceptions are never annotated with `@ResponseStatus`: the catch-all below runs before `ResponseStatusExceptionResolver` and would turn them into 500.
  - 400 for bean validation and for a path variable or parameter that cannot be converted (for example a non-numeric id): `errors[{field, message}]`.
  - 400 for malformed JSON and for an unknown enum value: the generic "Failed to read request" without `errors[]`, because Jackson's messages contain the rejected value. Field-level errors for these would be a change for all endpoints at once.
  - 400 for a field that fails a service-side check (FR-12 assignee): `common/InvalidFieldException` extends `ErrorResponseException` and builds its body with `ApiExceptionHandler.validationProblem`, so the body is the same `errors[]` shape as bean validation. It never carries the rejected value. No separate handler.
  - 409 for an optimistic-locking conflict (BR-15): `ObjectOptimisticLockingFailureException` reaches the advice and is handled in `ApiExceptionHandler` with the fixed detail "The data was changed by another request. Reload it and try again.". It comes from the transaction manager at commit, from a repository call at an auto-flush, or from an explicit repository `flush()`; the agent reply (FR-10) flushes before building its response, so its conflict surfaces there. It is a framework exception, so it has its own handler.
    Sources: `@Version` at the explicit `tickets.flush()` before building the response (FR-10, FR-11, FR-12), `@Version` at commit, and the explicit comparison of the client's version with the loaded entity (FR-11, FR-12; ADR-006). All three give the same 409 body.
  - 409 for an invalid status transition (section 2 of the requirements, BR-06, BR-07): `InvalidTicketTransitionException` is thrown by the `Ticket` aggregate and handled in `ApiExceptionHandler` with the fixed detail "The ticket's current status does not allow this action.". It is a domain exception, and the domain does not depend on Spring Web, so it has its own handler instead of extending `ErrorResponseException`.
  - The two 409 causes have different fixed details. Neither response carries an entity name, id, version or status value, and the exception message is never used.
  - 500 for any exception without a more specific handler: a fixed detail, the exception logged with its stack trace and never returned. Without it the error would go through an ERROR dispatch to `/error`, pass the security chain again and could come back as 401, 403 or an empty body. Spring Security exceptions are rethrown, so 401 and 403 stay with Spring Security.
  - A valid token whose user is missing or has another role is an `IllegalStateException` and a 500, not a 4xx: the MVP never deletes users or changes roles, so it signals a bug, not a client error.
- Integer fields in JSON bodies do not accept floating-point values (spring.jackson.deserialization.accept-float-as-int: false). A value like 0.9 is an unreadable body and gets the generic 400, the same as a non-numeric value. Reason: truncation would turn an invalid version into a valid one and pass the optimistic locking check.
- OpenAPI (NFR-07, step 6a):
  - `springdoc-openapi-starter-webmvc-ui` 3.2.0 (the 3.x line targets Spring Boot 4; 3.2.0 is built against Spring Boot 4.1). Through swagger-core it brings Jackson 2 (`com.fasterxml.jackson`), used only to write the spec; the API itself still serializes with Jackson 3.
  - Public in every profile, GET only: `/v3/api-docs`, `/v3/api-docs/**`, `/v3/api-docs.yaml`, `/swagger-ui.html`, `/swagger-ui/**`. Other methods on these paths and all other paths keep the existing rules, including denyAll for unknown paths. springdoc logs a startup warning that the docs are enabled in production; this is expected.
  - `common/OpenApiConfig` is the one place for the API info, the security scheme (HTTP bearer, JWT) and the global security requirement. Login opts out with an empty `@SecurityRequirements`, so its operation has `security: []`.
  - Each operation declares, with `@ApiResponse` and the `ProblemDetail` schema (`application/problem+json`), every 4xx it can actually return: the codes in its FR Errors row, 401 on every authenticated operation, 403 for the wrong role, and 400 wherever a path or query value can fail conversion. 500 is never declared: the catch-all is not part of the API contract.
  - Once an operation declares any `@ApiResponse`, springdoc stops generating its success response, so each operation also declares a bare success `@ApiResponse` (200, or 201 for FR-03). Its schema is still generated from the return type.
  - `springdoc.default-produces-media-type: application/json`: success responses are `application/json` without `produces` on the controllers.
  - `springdoc.override-with-generic-response: false`. With today's handlers (no `@ResponseStatus`) it has no visible effect (in step 6a the mutation produced an identical spec); it guards against advice responses being copied into every operation later.
  - `springdoc.writer-with-order-by-keys: true`, so the spec is deterministic.
  - The authenticated user id (`@CurrentUserId`) does not appear as a parameter: springdoc ignores `@AuthenticationPrincipal` parameters, also through the meta-annotation (checked in step 6a, covered by a test).
  - Each controller has `@Tag`; each operation has `@Operation(summary = "FR-xx: ...")`. Operation ids are generated (for example `list_2`); set them explicitly only if a generated client needs them.
  - No `@ResponseStatus` on exceptions, although the springdoc documentation suggests it for describing responses.
  - `OpenApiIntegrationTest` checks the generated spec against hardcoded tables of operations, response codes and parameters.
- Alternatives: package by layer (global `controllers/`, `services/`); a separate `message/` feature with its own service, which would create a second write path for messages; MapStruct. These add indirection or weaken the single write path.

## ADR-009: Authentication and authorization
Status: Accepted

- Decision: Spring Security as an OAuth2 resource server with JWTs signed by the application's own key. No custom security filters.
- Tokens: issued at `POST /api/auth/login` (FR-01) by `NimbusJwtEncoder`, HS256 with a symmetric key from `app.jwt.secret` (Base64, at least 256 bits, no default; `APP_JWT_SECRET` outside demo and tests). Claims: `iss`, `sub` (user id), `role`, `iat`, `exp`; no email or other personal data. Lifetime 60 minutes, no refresh token (NFR-01).
- Verification: `NimbusJwtDecoder` accepts HS256 only and validates the issuer, `exp` (required) and `nbf` against the application clock with the default 60 s skew.
- URL zones: `/api/customer/**` requires CUSTOMER, `/api/agent/**` requires AGENT, `POST /api/auth/login`, `GET /actuator/health`, `/error` and the GET-only API docs paths (ADR-008) are public, everything else is denied. Each role has its own endpoints and DTOs, so fields such as the assignee cannot leak to customers, and BR-02 is enforced in one place.
- Authorities: the `role` claim maps to `ROLE_<role>`. A valid token with a missing or unknown role gets no role authority and receives 403, not 401 (the caller is authenticated but not permitted, RFC 6750).
- Errors: 401 and 403 are Problem Details built by the common exception handler (NFR-03). Every rejected token gets the same body and `WWW-Authenticate: Bearer error="invalid_token"` without a description; the reason (expired, forged, malformed) is never disclosed.
- Stateless sessions; CSRF, form login, HTTP basic and logout are disabled because the token travels in the Authorization header, not in a cookie. No CORS: the frontend reaches the API same-origin through a dev proxy, and through a reverse proxy in production.
- Authorization rule: a customer sees only their own tickets, enforced in the query (`findByIdAndCustomerId`), not by filtering after loading. Another customer's ticket returns 404, the same as a missing one (BR-01). This prevents IDOR.
- Production note: tokens would come from a corporate identity provider (Keycloak, Azure AD) signed with RS256 and published via JWKS; the backend is already a resource server, so only the decoder configuration changes.
- Alternatives: server sessions with cookies; a hand-written JWT filter; shared API paths with method security (`@PreAuthorize`) and per-role serialization.

## ADR-010: Chat delivery
Status: Accepted for polling (implemented in the customer zone, details in ADR-015); SSE is still Planned.

- Decision: start with REST plus polling every 3-5 seconds, only while a ticket chat is open. Later: Server-Sent Events.
- Why not WebSocket: messages are sent through REST anyway; push is needed in one direction only. SSE is simpler to run and secure.
- Known issue: the browser `EventSource` cannot send an `Authorization` header, so SSE will need a fetch-based client or another token transport.

## ADR-011: One Angular app with two zones
Status: Accepted

- Context: an earlier implementation of the same domain had separate client and staff frontends.
- Decision: one Angular app with lazy-loaded `/client` and `/staff` route trees, each protected by a functional `canMatch` guard. No role goes to `/login`; a wrong role goes to the user's own zone.
- Why `canMatch`: an unauthorized user does not even download the other zone's code chunk.
- Roles are exactly `CUSTOMER` and `AGENT`, as in the database `CHECK` constraint; the role-to-zone mapping lives in one file (`core/auth/user-role.ts`).
- Alternatives: two separate apps or an Nx workspace. Duplicated shell, build and dependencies for no real gain at this size.

## ADR-012: Frontend stack and defaults
Status: Accepted

- Angular 22.2, created with `npx @angular/cli@22.2.2` (no global CLI, the version is pinned explicitly). Node 24.21 (Angular 22 requires 24.15+).
- Current Angular defaults kept: standalone components, signals, OnPush, zoneless change detection, Vitest (no browser needed in CI).
- Angular Material (M3 theme, azure-blue) over PrimeNG: official, released in lockstep with Angular, stable API.
- Known trade-off: fonts (Roboto, Material Symbols) load from the Google Fonts CDN. On a closed corporate network they would be self-hosted.

## ADR-013: Demo account seeding
Status: Accepted

- Decision: demo accounts (2 agents, 2 customers on example.com) are created by `DemoAccountSeeder`, 
an `ApplicationRunner` under `@Profile("demo")`. It inserts an account only if its email is missing, so restarts are idempotent. 
All accounts share one password from `app.seed.demo-password` (`application-demo.yaml`, overridable via `APP_SEED_DEMOPASSWORD`); 
there is no default in code and startup fails if it is missing or blank. Passwords are hashed with the shared BCrypt `PasswordEncoder` bean, the same one login uses.

## ADR-014: Frontend authentication

**Status:** Accepted
**Date:** 2026-10-25

### Context
The backend issues a stateless JWT on `POST /api/auth/login` (FR-01) and has no refresh token (NFR-01). The response shape, verified against a live response through the dev proxy, is:

    {
      "accessToken": "<JWT>",
      "expiresAt": "2026-10-25T14:52:29Z",
      "user": { "id": 1, "name": "Alice Agent", "role": "AGENT" }
    }

The token lives one hour. Logout (FR-02) is client-only. The zones `/client` and `/staff` are lazy routes guarded by `canMatch` (ADR-011). The frontend reaches the API only through the same origin (ADR-009). Errors follow RFC 9457 (ADR-008). A failed login returns 401 with `detail` "Invalid email or password." for both unknown email and wrong password.

### Decision

#### 1. Storage
- The whole login response is stored as JSON in `sessionStorage` under one key, `sms.session`.
- Not memory only: a reload would log the user out, which is poor UX with polling (NFR-06).
- Not `localStorage`: it is shared across tabs and survives a browser restart. With `sessionStorage` each tab is an independent session, and the session ends when the tab closes.
- No browser storage protects the token from XSS (a script running in the page can also send requests). XSS is prevented instead: Angular template escaping, no `innerHTML` with user data.

#### 2. Expiry
- The client never decodes the JWT; the token is an opaque string. Expiry comes from `expiresAt`.
- A session is valid when it exists and `Date.now() < Date.parse(expiresAt)`. This is the method `hasValidSession()`, not a `computed`: signals do not track time, so a `computed` would keep an expired session valid.
- An expired session is removed on startup, and guards reject it.
- No logout timer and no clock-skew margin. The server is the source of truth: any 401 ends the session.

#### 3. 401 and 403
- 401 from `POST /api/auth/login`: shown in the login form (`detail`); no logout.
- Any other 401: `logout({ expired: true })`, which navigates to `/login?expired=1`; the login page shows "Your session has expired. Please sign in again."
- `logout()` is idempotent: without a session it does nothing and does not navigate, so parallel 401s (polling plus a user action) cause one navigation.
- 403 does not log out: the session is valid, the screen handles it.
- No return URL: after login the user always lands on the home page of their zone. A return URL would need open-redirect and cross-zone checks.

#### 4. Interceptors
- Functional interceptors: `provideHttpClient(withInterceptors([authInterceptor, unauthorizedInterceptor]))`.
- `authInterceptor` adds `Authorization: Bearer <accessToken>` only when `req.url` starts with `/api/` and is not exactly `/api/auth/login`. Absolute URLs never receive the token. The token is read at request time, not captured. Without a session the request is sent without the header. No client-side expiry check before sending.
- `unauthorizedInterceptor`: on a 401 from any URL other than `/api/auth/login` it calls `logout({ expired: true })` and rethrows the error. Screens do not show their own message for 401.
- Dependencies are taken with `inject()` inside the interceptor function; no manual `Injector` workaround for the `AuthService` → `HttpClient` dependency.

#### 5. Guards and routes
- Zone guard (`canMatch` on `/client` and `/staff`): no valid session → `/login`; role does not match the zone → the user's own zone. Guards return a `UrlTree`, never call `router.navigate()`.
- Guest guard on `/login`: a valid session → the user's own zone.
- `''` and `**`: functional `redirectTo` → own zone with a valid session, otherwise `/login`.
- Guards are UX and bundle economy (`canMatch` does not download a foreign zone's code), not security. The server enforces access (ADR-009).

#### 6. Server errors
- `core/http/` holds a `ProblemDetail` type (`status`, `title`, `detail?`, `errors?: { field, message }[]`) and `toProblem(error: HttpErrorResponse)`.
- A body is accepted as ProblemDetail only if it is an object with a numeric `status`. Otherwise: status 0 → "Cannot reach the server. Please try again."; anything else → "Something went wrong. Please try again."
- The login form shows only `detail`. Mapping `errors[]` to form controls is deferred to the customer zone (FR-03).

#### 7. Login screen
- Typed Reactive Forms (`nonNullable`). Signal Forms are stable since Angular 22, but Reactive Forms remain the standard in existing codebases; revisit later.
- Validators: both fields required, email format. Any other rule (length limits) is taken from `docs/requirements.md` and the OpenAPI spec, never invented.
- A `submitting` signal disables the button and shows a spinner; the submit handler also ignores submits while a request is pending (Enter submits even with a disabled button).
- On success: navigate to the user's zone with `replaceUrl: true`, so Back does not return to the form.
- The `?expired=1` message is shown until the first submit; the error from `toProblem()` is shown until the next submit. The error block has `role="alert"`.
- `type="email"` with `autocomplete="username"`, `type="password"` with `autocomplete="current-password"`.
- Material: `mat-card`, `mat-form-field` with `matInput`, `mat-flat-button`, `mat-progress-spinner`.

#### 8. AuthService
- `providedIn: 'root'`. A private `signal<Session | null>` exposed via `asReadonly()`; `computed` for `user`.
- The session is restored synchronously in the constructor; no app initializer.
- Defensive parsing: corrupt JSON, missing fields, unparsable `expiresAt` or an unknown role → remove the key, session `null`.
- Storage is injected through a `SESSION_STORAGE` token (factory `() => sessionStorage`); the key `sms.session` is a single constant.
- `login(email, password): Observable<Session>` stores the session on success; the component navigates.
- `logout(options?: { expired?: boolean })` is the single path for FR-02 and for 401.
- No cross-tab synchronization (no `storage` event): sessions are per tab by design.

### Tests
Vitest with `provideHttpClientTesting` and `HttpTestingController`; guards, redirects and interceptors through `TestBed.runInInjectionContext`; time through `vi.setSystemTime`. Required cases:
- AuthService: restore a valid session; restore an expired one (key removed); corrupt JSON; unknown role; login stores the session; logout clears and navigates; a second logout does not navigate; `logout({ expired: true })` → `/login?expired=1`; a session that expires after login is no longer valid (fails if implemented with `computed`).
- authInterceptor: header on `/api/...`; no header on the login URL; no header on an absolute URL; no header without a session; token read at request time (login twice, the second token is sent).
- unauthorizedInterceptor: 401 → logout and rethrow; 401 from login → no logout; 403 → no logout.
- Guards: no session; expired session; each role on its own zone; each role on the other zone → own zone; guest guard with and without a session.
- `toProblem`: real ProblemDetail; status 0; string (HTML) body; null body.
- Login component: 401 shows `detail`; double submit sends one request; success navigates with `replaceUrl`; `?expired=1` shows the message.

### Consequences
- A reload keeps the session; a customer and an agent can be logged in side by side in two tabs.
- A stolen token is usable for up to one hour; this is mitigated only by preventing XSS.
- With a skewed client clock the client may consider a session valid a little longer; the 401 path covers it.
- After re-login the user starts from the zone home page, not from the page they were on.

### Alternatives considered
- Token in memory only; `localStorage`; httpOnly cookie (needs backend changes and CSRF protection, conflicts with the Bearer design).
- Decoding `exp` from the JWT on the client; a logout timer.
- One combined interceptor; class-based interceptors.
- Signal Forms.

## ADR-015: Customer zone

**Status:** Accepted
**Date:** 2026-10-26
**Amended:** 2026-10-28 (thread page details, post errors and Java whitespace before step 7b); 2026-10-29 (composer error state); 2026-11-01 (new ticket form error display before step 7c; bundle budget after step 7c); 2026-11-12 (location of the Java whitespace helper after ADR-016 §3)

### Context
The customer zone covers FR-03..FR-06 on top of the authentication from ADR-014. Response shapes were checked against `/v3/api-docs.yaml` and live responses:

    POST /api/customer/tickets            201, Location header, body CustomerTicketResponse
    GET  /api/customer/tickets?status=... 200, CustomerTicketSummary[]
    GET  /api/customer/tickets/{id}       200, CustomerTicketResponse
    POST /api/customer/tickets/{id}/messages  200, CustomerTicketResponse (updated status)

    CustomerTicketSummary:  id, subject, category, referenceNumber (string | null), status, createdAt, lastMessageAt
    CustomerTicketResponse: the same fields + messages[{ id, body, createdAt, authorRole }]

A validation failure returns 400 with `detail` "Validation failed." and a top-level `errors[{ field, message }]`. The order of `errors` is not guaranteed, and one field can have several entries. An unreadable body (for example an unknown category) returns 400 "Failed to read request" without `errors`. A non-numeric path id returns 400, a missing or foreign ticket 404 (BR-01).

The OpenAPI spec does not show every constraint: `subject` and `message` appear with `minLength: 0` and outside `required`, because the custom not-blank check is invisible to springdoc, and `errors` is not part of the `ProblemDetail` schema. Client rules therefore come from `docs/requirements.md`, not from the spec.

### Decision

#### 1. Routes
- Under the lazy `/client` tree (ADR-011): `''` → ticket list (FR-04), `tickets/new` → new ticket (FR-03), `tickets/:id` → thread (FR-05, FR-06). `tickets/new` is declared before `tickets/:id`. `ROLE_HOME` stays `/client`.
- A parent `ClientShell` component wraps the three pages and holds the zone navigation: a link to the list, the user's name and "Log out" (FR-02). The pages themselves have no logout button.
- After a successful create the app navigates to the new thread with `replaceUrl: true`, so Back returns to the list, not to the form.

#### 2. API service and types
- `features/client/customer-tickets-api.ts`: `providedIn: 'root'`, methods `list(status?)`, `get(id)`, `create(request)`, `postMessage(id, body)`, each returning an `Observable` from `HttpClient`. URLs are relative `/api/customer/...` (the auth interceptor adds the token).
- Types are written by hand from the OpenAPI spec in `features/client/customer-ticket.ts`. No client generator (operationIds are generated, see the backlog).
- Not `httpResource`: polling needs explicit control over when a request starts and which response is applied.

#### 3. Ticket id
- The `:id` route parameter is kept as a string and passed to the URL with `encodeURIComponent`, never converted to a number: a Java `long` can exceed `Number.MAX_SAFE_INTEGER`. The backend validates it.
- The thread page reads the id once from the route snapshot. The UI has no link from one thread to another, so Angular never reuses the thread component for a different id: leaving a thread through the list destroys it, and an id typed in the address bar reloads the app.
- 400 and 404 from `GET /tickets/{id}` show the same "Ticket not found" view with a link to the list, and polling stops.

#### 4. Polling (NFR-06, ADR-010)
- Only on the thread page, every 4 seconds, starting after the first successful load.
- Only two completions schedule the next poll: the first successful load and a poll. A reload (§6) and a message post never schedule one. There is one timer: scheduling clears the pending timer first, and it does nothing unless polling is active, the page is not destroyed and the tab is visible. The check happens at the moment of scheduling, because completion handlers also run when a request is cancelled or has failed. At most one poll is in flight; a reload and a post may run alongside a poll, and sequence numbers decide which response wins.
- Tab visibility comes from `document.visibilityState` and the `visibilitychange` event, with `document` taken from `inject(DOCUMENT)` so tests can control it:
  - when the tab becomes hidden, a scheduled poll is cancelled; a poll already in flight completes and is applied, but the next one is not scheduled;
  - when the tab becomes visible, a poll is sent at once, unless one is already in flight; after it, polling continues on the normal schedule;
  - if the tab is hidden when the page opens, the first load still runs, and polling starts when the tab becomes visible.
- Polling stops when the page is destroyed (`DestroyRef`); the visibility listener is removed and requests in flight are cancelled.
- Every response carries the whole thread and replaces the state.
- Every thread request (first load, Retry, poll, reload, message post) gets an increasing sequence number when it starts. A response, success or error, is applied only if its number is greater than the last applied one; a stale response is ignored completely, including its error. So a poll that started before a message post cannot overwrite the newer thread, and a stale failed poll cannot show the error note after a newer success. Two exceptions: a 401 always stops polling, even when it is stale, because the session is over; and the composer outcome follows the post's own response (§6).
- Errors of the first load, polls and reloads:
  - 401: the interceptor ends the session (ADR-014), and the page stops polling itself; it does not rely on being destroyed by the navigation. The page shows nothing of its own (ADR-014): on the first load the spinner stays; after it, the thread stays without a note;
  - 400/404: "Ticket not found", polling stops;
  - any other error (network, 5xx): before the first success, the first-load error view (§8); after it, the last data stays, a non-blocking "Cannot refresh the conversation" note is shown, polling continues, and the note disappears after the next applied success.
- Errors of a message post belong to the composer (§6) and never change the thread state: no note, and they do not count as applied. The exceptions are 404 ("Ticket not found" and polling stops, sequence-checked like any thread response), 401 (polling stops) and 409 (a reload).
- The ticket list is not polled; it loads when the page opens and when the filter changes.

#### 5. New ticket form (FR-03)
- Typed Reactive Forms (`nonNullable`), as in ADR-014 §7.
- Client validators follow FR-03, BR-11 and BR-18: `subject` required, not blank, at most 200 characters after trimming; `category` required, one of `GENERAL`, `POLICY`, `CLAIM`; `referenceNumber` optional, a blank value counts as absent, otherwise after trimming 1–50 characters of `[A-Za-z0-9-]`; `message` required, not blank, at most 4000 characters counted as typed. Lengths are JavaScript string lengths (UTF-16 code units), the same unit as Java's `String.length()`.
- "Blank" and "trimming" follow Java, because the backend uses `String.isBlank()` and `strip()` and never `trim()` (`NotBlankTextValidator`, `Message`, `Ticket`). A character is whitespace when `Character.isWhitespace` says so: U+0009–U+000D, U+001C–U+001F and the Unicode categories Zs, Zl and Zp except U+00A0, U+2007 and U+202F. U+FEFF is not whitespace. A value is blank when it has only such characters; trimming removes them from both ends. One helper implements this for the form and the composer; since step 8c it is `shared/text/java-whitespace.ts`, which the agent composer uses too (ADR-016 §3). NUL characters, which the backend also rejects, are not checked on the client; the server's 400 is shown.
- `category` has no preselected value: the customer chooses it, because the category decides how the ticket is handled. The control is `TicketCategory | null` with `Validators.required` and holds `null` until a category is chosen; the request type keeps `category: TicketCategory`, and the handler narrows the value after the validity check.
- Labels: "Subject", "Category", "Reference number (optional)", "Message". "Optional" is part of the label, not a hint, because Material hides hints while an error is shown. The button is "Create ticket", with a spinner while submitting (ADR-014 §7).
- Values are sent as typed; the server normalizes them.
- Client validation errors are shown, unlike in the composer (§6): the form has four fields, and a disabled button alone does not tell which one is wrong. A control shows its error with the standard Material rule `invalid && (touched || submitted)`: after it loses focus or after a submit attempt, never while the user types into a field that has not lost focus yet. No custom `ErrorStateMatcher`.
- Each control shows one error at a time: the server error if there is one, otherwise the first failed client rule in this order: required/blank, then length or format. Texts:
  - `subject`: "Enter a subject." / "Use at most 200 characters.";
  - `category`: "Choose a category.";
  - `referenceNumber`: "Use 1–50 letters, digits or hyphens.";
  - `message`: "Enter a message." / "Use at most 4000 characters.".
- `message` has the hint "n / 4000" and no `maxlength` attribute, as in the composer (§6). `subject` and `referenceNumber` have no counter; their limits are shown as errors.
- The submit button is disabled only while `submitting`, never because the form is invalid: a disabled button cannot be pressed, so the `submitted` branch of the rule above would be unreachable. A submit of an invalid form sends no request. Its errors appear because the submit sets `FormGroupDirective.submitted` before `ngSubmit`, and the rule above reads it. There is no `markAllAsTouched()` call: with the standard rule it has no visible effect, and no test could guard it.
- A `submitting` signal disables the button; the submit handler also ignores submits while a request is pending (Enter submits even with a disabled button, ADR-014 §7). The controls are not disabled while submitting: `enable()` after the response runs the validators again and would wipe the `server` errors set by the error handler.
- On 400 with `errors`: each entry is set on the control named by `field` as the error `server` (`setErrors`); several messages for one field are joined with "; ". Control names equal the request's JSON field names (checked against a live 400). A `field` counts as known only when it is an own control name (`Object.hasOwn(form.controls, field)`), so a name such as `constructor` goes above the form. A server error is cleared when the user edits that control: the next value change runs the validators again and replaces the errors set by `setErrors`. Entries with an unknown `field`, an empty `errors` array, and errors without `errors` are shown as one message above the form from `toProblem().detail`, with `role="alert"`, until the next submit. A 401 shows nothing (ADR-014).
- On success the form is not reset: the app navigates to the thread (§1). So the composer issue where `form.reset()` leaves `FormGroupDirective.submitted` set does not arise here.

#### 6. Thread and composer (FR-05, FR-06)
- A header shows the subject, status, category, the reference number as "Ref. ..." only when it is not null, and the creation date. It is rendered from the applied thread, so the status changes as soon as a response with a new status is applied.
- Messages in server order (NFR-05). Customer and agent messages are visually distinct by `authorRole` and labelled "You" and "Agent"; each shows its date.
- Message bodies are rendered with interpolation and `white-space: pre-wrap`, never `innerHTML`.
- The composer appears after the first successful load and is not shown in the "Ticket not found" view.
- Composer: `body` required, not blank (§5), at most 4000 characters counted as typed (UTF-16 code units); sent only with the button (Enter adds a new line). There is no `maxlength` attribute, because the browser would silently cut pasted text; a hint shows the count as "n / 4000". The send button is disabled while the body is invalid or a post is pending, and the submit handler also ignores submits while a post is pending (§5). Invalid input is never shown as an error: no error text and no error state of the field (no error color), neither after the field loses focus nor after a successful send clears it. Only the disabled button and the count reflect it. A server error from a post is shown under the composer as text that does not depend on the field's error state.
- On a CLOSED ticket the composer stays available with the hint "Sending a message reopens this ticket."
- The composer outcome follows the post's own response, even when its thread is stale and not applied (§4): on success the text is cleared; on 401 the text stays and nothing is shown (ADR-014); on any other error the text stays and `toProblem().detail` is shown under the composer until the user edits the text or sends again. On 409 the thread is also reloaded at once, as a new numbered request. 404 shows "Ticket not found" as in §3.
- No optimistic message before the response.

#### 7. Ticket list (FR-04)
- A single-choice status filter: All, Open, Answered, Customer replied, Closed. "All" sends no `status` parameter. The choice lives in a signal, not in the URL.
- Changing the filter cancels the pending list request (`switchMap`), so only the response for the current filter is shown. "Retry" repeats the request for the current filter.
- Each row shows subject, category, reference number, status and last activity, and opens the thread. A "New ticket" action opens the form.

#### 8. States and display
- The list shows a spinner instead of the rows, the empty text or the error on every pending request (first load, filter change, Retry). The filter stays enabled, so changing it again cancels the pending request. The thread shows a spinner only on its first load; polls never show one.
- Spinners have an accessible label: "Loading tickets" on the list, "Loading conversation" on the thread.
- Empty list: "No tickets yet" with a "New ticket" action. Empty result with a filter: "No tickets with this status".
- A failed list load: `toProblem().detail` with a "Retry" button.
- A failed first thread load other than 400/404/401: `toProblem().detail` with a "Retry" button. Polling does not start until a load succeeds; "Retry" shows the first-load spinner again.
- Dates use `DatePipe` in the browser's time zone. Status and category labels are defined in one place in the zone.

### Tests
Vitest with `provideHttpClientTesting` and `HttpTestingController`, `MemoryStorage` per TestBed; polling time through Vitest fake timers; tab visibility through a controlled `document`. Required cases:
- API service: each method calls the right URL and method; `list()` without a status sends no parameter; an id is URL-encoded and not converted to a number.
- Whitespace helper: spaces, tabs, newlines, U+001C, U+2028 and U+3000 are blank; U+00A0, U+2007, U+202F and U+FEFF are not; the empty string is blank. Strip removes whitespace only from both ends and keeps U+00A0 and inner whitespace.
- Polling: the next request starts only after the previous one completed (a slow response produces no second request); a poll response that started before a message post and arrives after it is ignored; a stale poll error after a newer success shows no note; hidden tab → no requests, visible again → one request at once; visible again while a poll is in flight → no second request; hidden when the page opens → the first load runs, no poll until visible; a reload after a 409 neither adds nor moves a poll (pinned by time, not only by count); destroy while a poll is in flight cancels it and nothing is sent afterwards, also after the tab becomes visible; 401 stops polling without destroying the page, also when it is stale; 404 and 400 stop polling and show "Ticket not found"; a 5xx keeps the old thread, shows the note, polling continues, and the note disappears after the next success; a post 400 or 5xx changes no thread state.
- Thread: the first load shows the spinner; a 5xx on the first load shows the detail and "Retry", no poll starts, and polling starts after a successful retry; a 401 on the first load keeps the spinner; the header shows the new status after a successful post; "Ref." is not shown for a null reference number.
- Form: field errors from `errors[]` land on their controls regardless of order; two messages for one field are both shown; an unknown field and a 400 without `errors` show the message above the form; a server error clears when its control changes; double submit sends one request (the handler is called directly); success navigates to the thread with `replaceUrl`; boundary lengths (subject 200/201 after trimming and 200 characters plus surrounding spaces valid, message 4000/4001 and 4000 characters plus a trailing space invalid, reference number 50/51 after trimming); a blank reference number is valid; a subject of only U+00A0 is valid; a subject of only U+001C is invalid; an entry with the field `constructor` shows the message above the form; an empty `errors` array shows the message above the form; the message above the form disappears on the next submit; a 401 shows no message and enables the button again.
- Form error display, through the real submit button and real focus changes, not by calling the handler or setting `touched` directly: an invalid untouched field shows no error; it shows its error after losing focus; the submit button is enabled while the form is invalid; a submit of an empty form sends no request and shows the error on every invalid field, including "Choose a category."; a server error is shown instead of a client error on the same field; the button is disabled while submitting.
- Composer: double submit sends one request (the handler is called directly, not through the disabled button); error keeps the text; success clears it, also when its response is stale and not applied; 409 shows the detail and reloads; a post 401 keeps the text and shows nothing; the CLOSED hint is shown only for CLOSED; boundary length 4000/4001, and 4000 characters plus a trailing space are invalid; a body of only U+00A0 is valid and is sent; a body of only U+001C is invalid; an empty or invalid body does not put the field into the error state, after the field loses focus and after a successful send clears it; a server error is still shown.
- List: "All" sends no parameter; a filter sends `?status=...`; changing the filter cancels the pending request; empty and filtered-empty texts; error with Retry for the current filter; the spinner is labelled "Loading tickets".

### Consequences
- While a server error stays on a form control, the form is invalid, so a submit without editing that control sends nothing and only shows the errors. Server validation is deterministic, so the same request would get the same 400.
- A reloaded thread page reloads the conversation; the filter on the list resets to All after a reload.
- With polling every 4 seconds, an agent reply appears in up to about 4 seconds plus request time while the tab is visible.
- A poll that starts after a message post but is handled first by the server can win the sequence check without the new message. The text is already cleared, and the message appears with the next poll, within about 4 seconds. The window is the duration of the post request, so the case is rare.
- A future link from one thread to another must read the id from `paramMap` and restart the load and polling, because Angular reuses the component when only the parameter changes.
- Ids inside JSON bodies are JavaScript numbers after parsing, so the list builds thread links from numbers. They are exact up to `Number.MAX_SAFE_INTEGER` (about 9·10^15 rows); a full fix would serialize ids as strings on the backend and is out of scope.
- The server stays the only authority for validation (NFR-04); client checks only prevent obvious round trips, and with Java whitespace rules they never block a value the server accepts.
- Lazy routes do not keep shared library code out of the initial bundle. esbuild puts each module into exactly one chunk, so a library file the initial code already uses (`@angular/common`, the router, Material ripple) also carries the parts that only the customer zone needs. Step 7a grew the initial bundle from 453.59 kB to 489.14 kB, although no file of the zone is in it; the zone's own code stays in its lazy chunk. The 500 kB warning budget stayed after step 7a, with the rule to measure with `ng build --stats-json` before choosing a fix when a later step reaches it.
- Step 7c (the `mat-select` in the new ticket form) grew the initial bundle from 489.54 kB to 506.92 kB, again with no file of the zone in it. Measured against a baseline build of the previous commit: +8.95 kB of CDK keyboard-navigation modules (`_list-key-manager`, `_a11y-module`, `_typeahead` and smaller ones) and rxjs operators that enter the initial graph through barrels (`cdk/a11y`, `cdk/coercion`, `cdk/platform`, `rxjs`) already imported by Material button and form field; +8.01 kB of growth inside modules already in initial (`core/_debug_node` +6.14 kB, `platform-browser` +0.96 kB, `cdk/private` +0.89 kB), not attributed per export; +0.42 kB of chunk glue. The select, its options and the CDK overlay stay in the lazy chunk (72.59 kB → 158.64 kB). The same CDK code would enter initial with the first select or dialog in either zone, so replacing `mat-select` with a native select would only postpone it. The initial warning budget is raised to 550 kB; the error budget is unchanged. The rule stays: a step that crosses the warning budget measures against a baseline build before choosing a fix.

### Alternatives considered
- Filter in the URL query string (survives a reload; deferred).
- `httpResource` or `rxResource` for loading and polling.
- A fixed `setInterval` (requests can overlap) instead of scheduling after completion.
- An optimistic message before the server response.
- A generated API client from the OpenAPI spec.
- Reading the thread id from `paramMap` now: code for a navigation the UI cannot produce.
- An immediate reload when a successful post response is stale: one more request and test for a rare case that the next poll covers.
- Scrolling to the last message on load and after each response: scrolling on every poll disturbs reading older messages; doing it right needs "is the user at the bottom" tracking (deferred).
- A `maxlength` attribute on the composer: the browser silently cuts pasted text.
- JavaScript `trim()` for blank checks: it differs from Java in both directions, blocking bodies of U+00A0 the server accepts and letting through bodies of U+001C–U+001F the server rejects.
- Showing post errors as the thread note: a post error answers the user's action, not the state of the thread, and would appear twice.
- Disabling the form's submit button while the form is invalid, as in the composer: with four fields the user is not told which one is wrong, and errors after a submit attempt could never appear.
- `markAllAsTouched()` on an invalid submit: redundant with `FormGroupDirective.submitted` under the standard error rule (a mutation removing it changes nothing visible).
- A native `<select matNativeControl>` instead of `mat-select` to stay under 500 kB: saves at most 17.38 kB of initial (unmeasured), but the same CDK code arrives with the first select or dialog in the agent zone.
- `GENERAL` as the preselected category: fewer clicks, but tickets would end up in the wrong category when the customer does not notice the field.

## ADR-016: Agent zone

**Status:** Accepted for §1 (step 8a), §2 (step 8b), §3 (step 8c) and §4 (step 8d)
**Date:** 2026-11-03
**Amended:** 2026-11-04 (results of step 8a); 2026-11-05 (§2 before step 8b; plan review of step 8b); 2026-11-11 (results of step 8b); 2026-11-12 (§3 before step 8c; results of step 8c); 2026-11-15 (§4 before step 8d; planning questions of step 8d); 2026-11-30 (results of step 8d)

### Context
The agent zone covers FR-07..FR-13 on top of the authentication from ADR-014; today `/staff` holds only a placeholder page with "Log out". The backend for FR-07..FR-12 is in place:

    GET  /api/agent/tickets?status=&assigneeId=&unassigned=&customerId=   200, AgentTicketSummary[]
    GET  /api/agent/customers                    200, AgentCustomerSummary[]
    GET  /api/agent/tickets/{id}                 200, AgentTicketResponse (with version)
    POST /api/agent/tickets/{id}/messages        200, AgentTicketResponse
    PUT  /api/agent/tickets/{id}/status          200, AgentTicketResponse (new version)
    PUT  /api/agent/tickets/{id}/assignee        200, AgentTicketResponse

The FR-12 assignee selector ("to themselves or to another agent") and the FR-07 assignee filter need the list of agents, and no endpoint returns it. The caller's own id is in the session (ADR-014), so "assign to me" and "my tickets" work without it, but another agent can be chosen only by id. Collecting assignees from queue responses misses an agent who has no tickets and depends on the current filter. FR-13 was therefore added to the requirements before any agent zone code.

The work is split into steps, one concern each:
- 8a: backend, FR-13 (§1);
- 8b: ticket queue and the customer summary (FR-07, FR-08);
- 8c: ticket detail, thread, reply and polling (FR-09, FR-10);
- 8d: status change and assignment with `version` and 409 handling (FR-11, FR-12).

The frontend decisions for 8b..8d are added to this ADR before each step, as with ADR-015. Whether the agent thread shares the polling code of `features/client/ticket-thread-store.ts` or has its own store is decided in §3: it has its own store.

### Decision

#### 1. Agent list (FR-13, step 8a)
- `GET /api/agent/agents` in the `user/` package: the list reads users only, not the `Ticket` aggregate (ADR-008). FR-08 stays in `ticket/` because it aggregates tickets.
- `user/AgentController` (`@Tag(name = "Agents")`, `@Operation(summary = "FR-13: List agents")`) calls a `@Transactional(readOnly = true)` method of a `user/AgentService`; controllers do not call repositories, as in FR-08.
- Response: a JSON array of `user/AgentRef(long id, String name)`. No email: agents choose each other by name, and the field is not needed by FR-07 or FR-12. No wrapper object and no pagination (out of scope for the MVP).
- One JPQL constructor expression in `UserRepository.findAgents()`: `select new ...AgentRef(u.id, u.name) from User u where u.role = AGENT order by u.name, u.id`. Only these two columns are read, so no entity and no password hash is loaded. The role is checked in the query, because the database does not check the assignee's role (section 5 of the requirements).
- Order (NFR-05): `name` ascending in the database collation, then `id` ascending. The collation decides how case, spaces and punctuation compare; the client shows the list in server order and does not sort it again. The database collation is `en_US.utf8` with the libc provider (checked in step 8a).
- Security: `/api/agent/**` already requires AGENT (ADR-009); no configuration change. 401 without a token, 403 for a customer.
- OpenAPI: a bare 200, plus 401 and 403 with the `ProblemDetail` schema, the same set as FR-08 (ADR-008). No parameters.


#### 2. Queue and customer summary (FR-07, FR-08, step 8b)
Response shapes come from the backend records and `AgentTicketControllerTest`, which checks the exact keys of every queue item, including an unassigned one:

    AgentTicketSummary:   id, subject, category, referenceNumber (string | null), status,
                          customer { id, name, email }, assignee ({ id, name } | null), lastMessageAt
    AgentCustomerSummary: id, name, email, ticketCount, activeTicketCount, lastMessageAt
    AgentRef:             id, name

`assignee` is always present and is `null` for an unassigned ticket; there is no global `NON_NULL` inclusion. The manual check of step 8b compares one live response with these shapes.

Routes and shell:
- Under the lazy `/staff` tree (ADR-011): `''` → ticket queue (FR-07), `customers` → customer summary (FR-08), `customers/:customerId` → that customer's tickets. `ROLE_HOME` stays `/staff`.
- A parent `StaffShell` wraps the pages and holds the zone navigation: "Queue" (`/staff`), "Customers" (`/staff/customers`), the user's name and "Log out" (FR-02). Its `nav` has `aria-label="Agent zone"`. It replaces the placeholder `TicketQueue` page; the pages have no logout button.
- Headings and route titles: the queue "Ticket queue", the summary "Customers" (`customer-summary.ts`, `CustomerSummary`), a customer's page "Customer tickets" as the route title (its heading is described below).
- One `TicketQueue` component serves `''` and `customers/:customerId`. It reads `customerId` once from the route snapshot. The UI has no link from one customer's tickets to another's, so Angular never reuses the component for a different customer (ADR-015 §3); a future link of that kind must read `paramMap`.
- `:customerId` stays a string and is never converted to a number (ADR-015 §3): it goes into `HttpParams` as it is, and the backend validates it.

Shared ticket types:
- `TicketStatus`, `TicketCategory`, `STATUS_LABELS` and `CATEGORY_LABELS` move from `features/client` to `shared/ticket/` (`ticket.ts`, `ticket-labels.ts`), with no copy left in either zone. `features/client/ticket-labels.ts` is deleted; `customer-ticket.ts` re-exports the two types, so the customer zone changes only imports and its specs stay unchanged.
- Code used by both lazy zones belongs in a lazy chunk shared by them, not in the initial bundle. The build checks it (Tests, step 8b).

API service and types:
- `features/staff/agent-api.ts`: `providedIn: 'root'`, methods `tickets(filter)`, `customers()`, `agents()`, each returning an `Observable` from `HttpClient` with a relative `/api/agent/...` URL. Steps 8c and 8d add their methods here.
- Types are written by hand in `features/staff/agent-ticket.ts`: `AgentTicketSummary`, `AgentCustomerSummary`, `AgentRef`, and the request filter `AgentTicketFilter { statuses: TicketStatus[]; assigneeId?: number; unassigned?: boolean; customerId?: string }`.
- `tickets()` builds the parameters: one `status` parameter per value in the given order (the repeated form of FR-04), none for an empty list; `assigneeId` when set; `unassigned=true` only when `unassigned` is true; `customerId` when set. No other parameters.

Filters:
- Filter values are string keys, never `null`. `mat-select` treats an option with a `null` value as a reset: it is never shown as selected (`@angular/material` v22.2.5, `select.ts` `_selectOptionByValue` and `_onSelect`), and the status filter has two choices that send no `status` value (Active sends three, All none), which one `null` could not tell apart.
  - status: `'active' | 'all' | TicketStatus`; Active is every status except CLOSED (OPEN, ANSWERED, CUSTOMER_REPLIED), All sends no `status`, a single status sends that value;
  - assignee: `'anyone' | 'unassigned' | 'agent:<id>'`; Anyone sends nothing, Unassigned sends `unassigned=true`, an agent sends `assigneeId`.
- One function, `toTicketFilter(status, assignee, customerId?)` in `features/staff/queue-filter.ts`, turns the two keys and the optional `customerId` into an `AgentTicketFilter`; the component holds only keys.
- Status: a single-choice `mat-button-toggle-group` in the order Active, All, Open, Answered, Customer replied, Closed. The default is Active in the queue and All on a customer's page: an agent opens a customer to see the history, and an All response that is empty means the customer has no tickets (below). A click on the toggle that is already checked still emits `change` (`button-toggle.ts` `_onButtonClick`), so the handler ignores a key equal to the current one, as in `my-tickets.ts`.
- Assignee: a `mat-select` labelled "Assignee" with Anyone (default), Unassigned and the agents from FR-13 in server order (NFR-05; the client never sorts). The caller's own entry reads "<name> (you)", by comparing `id` with `AuthService.user().id`. A choice of the option that is already selected emits nothing (`select.ts` `_onSelect` propagates only when the selection changed), so no guard is needed.
- The agent list is loaded once when the page opens, alongside the first queue request and independently of it. Until it arrives, the select offers Anyone and Unassigned. If it fails, the queue works as usual, the select keeps those two options, and the note "Cannot load agents" is shown next to it; there is no retry until the page is opened again.
- Both filters live in signals, not in the URL. Each change sends one request with both current values; a pending queue request is cancelled (`switchMap`), so only the response for the current filters is shown. "Retry" repeats the request for the current filters. The queue is not polled (NFR-06 covers only threads).

Queue table:
- `mat-table` with the array as data source; every response is a new array, so the table renders it again. No sorting and no paginator: server order (NFR-05), pagination is out of scope.
- Columns: Subject, Customer (name, with the email on a second line), Category, Ref. (the reference number, empty when `null`), Status, Assignee (the name, or "Unassigned" when `null`), Last activity. On a customer's page the Customer column is hidden; the customer is in the heading.
- Rows are not links in step 8b; the link to `/staff/tickets/:id` comes with the thread in step 8c.

Customer's tickets page (`customers/:customerId`):
- The heading is the customer's name with the email under it, taken from the first row of any applied response and kept from then on, also when a later filtered response is empty. Until it is known the heading is "Customer tickets". A link "All customers" leads back to the summary. A customer from FR-08 always has at least one ticket, so the first response with the default All filter carries the name without an extra request.
- With both filters at their defaults (All, Anyone), an empty response means the id is not a customer with tickets. A 400, with any filters, means the id is not a valid number: the filters the UI can send are always valid. Both show "No tickets for this customer"; the "All customers" link of the heading stays, and the message has no second link. A 400 does not offer "Retry", because the same request gets the same answer.

Customer summary (`customers`):
- `mat-table` with the columns Customer (the name as a link to `customers/:id`), Email, Tickets (`ticketCount`), Active (`activeTicketCount`), Last activity, in server order (NFR-05). The link is in the name cell, not a click handler on the row, so it works with the keyboard and opens in a new tab.
- Loaded when the page opens; "Retry" on error. No filters.

States and display:
- Every queue request shows a spinner instead of the table, the empty text or the error; the filters stay enabled, so a new choice cancels the pending request (ADR-015 §8). Spinner labels: "Loading tickets" on both queue pages, "Loading customers" on the summary.
- Empty texts: the queue with All and Anyone shows "No tickets yet"; a customer's page with All and Anyone shows "No tickets for this customer" (above); any other empty queue response shows "No tickets match these filters"; an empty summary shows "No customers with tickets yet".
- Any other error shows `toProblem().detail` with "Retry". A 401 has no special case, as in the customer list: the interceptor ends the session (ADR-014).
- Dates use `DatePipe` with the format `medium` in the browser's time zone, as in the customer zone.

#### 3. Ticket thread, reply and polling (FR-09, FR-10, step 8c)
Response shapes come from the backend record `AgentTicketResponse` and a live check before step 8c (`GET`, `POST .../messages`, `GET` on one ticket):

    AgentTicketResponse: id, subject, category, referenceNumber (string | null), status,
                         customer { id, name, email }, assignee ({ id, name } | null),
                         createdAt, updatedAt, lastMessageAt, version,
                         messages [{ id, body, createdAt, author { name, role } }]
    POST /api/agent/tickets/{id}/messages  body { body }  200, AgentTicketResponse

A message author has a name and a role but no id. In the live check the post returned the new status ANSWERED, the new message last and the version raised by one, and the next `GET` returned the same body.

Routes:
- `tickets/:id` under `StaffShell` → `AgentTicketThread` (`features/staff/agent-ticket-thread.ts`), route title "Ticket".
- `:id` stays a string and goes into the URL with `encodeURIComponent` (ADR-015 §3). The page reads it once from the route snapshot. The only way out of a thread to another ticket goes through a queue page, which destroys the thread component, so Angular never reuses it for a different id.
- On both queue pages the subject cell becomes a link to `/staff/tickets/<id>`. The link is in the cell, not a click handler on the row, as in the summary (§2). Ids come from JSON numbers (ADR-015, Consequences). The step 8b case "rows contain no links" is replaced by this.

API service and types:
- `AgentApi` gets `ticket(id: string)` (`GET /api/agent/tickets/{id}`) and `postMessage(id: string, body: string)` (`POST .../messages` with `{ body }`).
- `features/staff/agent-ticket.ts` gets `AgentTicketResponse` and `AgentTicketMessage`, written by hand from the shapes above. `assignee` is `{ id, name } | null`; `author` is `{ name: string; role: UserRole }`.

Store:
- `features/staff/agent-thread-store.ts`, `AgentThreadStore`: the agent zone's own copy of `TicketThreadStore`, adapted to `AgentApi` and `AgentTicketResponse`, provided by the page. `features/client/ticket-thread-store.ts` and its spec do not change.
- It follows ADR-015 §4 without exceptions: polling every 4 seconds after the first successful load, one timer, at most one poll in flight, tab visibility through `inject(DOCUMENT)`, stop on destroy, sequence numbers for every thread request, a stale 401 still stops polling, 400 and 404 show "Ticket not found", any other error after the first success shows the note "Cannot refresh the conversation". The poll interval is a constant of the agent zone with the same value (NFR-06).
- Post errors follow ADR-015 §4 and §6: 401 stops polling; 404 shows "Ticket not found"; 409 reloads the ticket at once as a new numbered request. For an agent a 409 means a CLOSED ticket (BR-06) or a concurrent change (BR-15); both get the same handling. Any other post error belongs to the composer only.
- `version` is part of the applied ticket and is not used in step 8c. Step 8d adds the status and assignee actions to this store, so that their responses also go through the sequence numbers.
- Own copy, not a shared core: step 8d adds actions that only the agent has, and the customer store is finished and tested. The cost is two copies of the polling rules (Consequences).

Java whitespace:
- `features/client/java-whitespace.ts` and its spec move to `shared/text/` unchanged, with no copy left in either zone, as the shared ticket types in §2. The customer zone changes only the imports in `ticket-thread.ts` and `new-ticket.ts`; its specs pass unchanged. The rules mirror the backend, so both zones must use the same code.
- The agent composer has its own small not-blank validator on top of `isJavaBlank`, as each customer page has (the backlog item to merge them stays).

Header:
- The subject as the heading; status, category, "Ref. ..." only when the reference number is not null, and the creation date (ADR-015 §6).
- The customer: the name as a link to `/staff/customers/<customer.id>`, with the email next to it.
- The assignee: "Assigned to <name>", with " (you)" when `assignee.id` equals `AuthService.user().id` (as in the §2 selector), or "Unassigned" when `null`.
- Everything is rendered from the applied ticket, so the status and the assignee change as soon as a response is applied, for example after the first reply to an unassigned ticket (TR-02, BR-09).

Messages:
- Server order (NFR-05). Each message shows "<author name> · <role label>" (Customer or Agent) and its date. Customer and agent messages are visually distinct by `author.role`: agent messages on the right and customer messages on the left, the reader's own side, mirrored from the customer zone.
- No "You" mark: the author has no id, and comparing names would mark another agent's message when two agents share a name (§2, Consequences). An author id in the response is in the backlog.
- Bodies are rendered with interpolation and `white-space: pre-wrap`, never `innerHTML`.

Composer (FR-10):
- The rules of ADR-015 §6: `body` required, not blank by Java's rules, at most 4000 characters counted as typed; sent only with the button; no `maxlength` attribute; the hint "n / 4000"; invalid input never shown as an error; double submit ignored while a post is pending; the outcome follows the post's own response, also when it is stale (success clears the text; 401 keeps it and shows nothing; any other error keeps it and shows `toProblem().detail` under the composer until the user edits the text or sends again). No optimistic message.
- On a CLOSED ticket the field stays editable, "Send" is disabled, and the hint reads "This ticket is closed. Reopen it to reply." So text typed while a poll brings CLOSED is kept. The reopen action comes in step 8d.
- A post that races a close (the ticket closed after the last applied response) gets 409: the text stays, the detail is shown, and the ticket is reloaded.

States:
- As in the customer thread (ADR-015 §8): a spinner labelled "Loading conversation" only on the first load; a failed first load other than 400/404/401 shows the detail with "Retry"; "Ticket not found" with the link "Back to the queue" (`/staff`); the composer appears after the first successful load.
- Dates use `DatePipe` with the format `medium`.

#### 4. Status change and assignment (FR-11, FR-12, step 8d)
Requests and errors were checked live on one ticket before step 8d:

    PUT /api/agent/tickets/{id}/status    body { status: "CLOSED" | "OPEN", version }  200, AgentTicketResponse
    PUT /api/agent/tickets/{id}/assignee  body { assigneeId, version }                 200, AgentTicketResponse

- An assignment raised the version by one. Assigning the current assignee again returned 200 with the same version (the FR-12 no-op).
- A stale version: 409 with the detail "The data was changed by another request. Reload it and try again."
- A transition outside TR-07/TR-08 (OPEN → OPEN): 409 with the detail "The ticket's current status does not allow this action."
- A customer as the assignee: 400 "Validation failed." with `errors[{ field: "assigneeId", message: "must be an existing agent" }]`.

API service and types:
- `AgentApi` gets `changeStatus(id: string, status: ManualTicketStatus, version: number)` and `assign(id: string, assigneeId: number, version: number)`. The bodies are exactly `{ status, version }` and `{ assigneeId, version }`.
- `agent-ticket.ts` gets `ManualTicketStatus = 'CLOSED' | 'OPEN'`, the only values FR-11 accepts.

Store:
- `AgentThreadStore` gets `changeStatus(status)` and `assign(assigneeId)`. Each sends the `version` of the latest applied ticket at the moment it starts, takes a sequence number like a post, and returns an `Observable<void>` that completes or errors with its own response, applied or not (§3, ADR-015 §6).
- A success is applied through the sequence check, so a poll that started before the action and arrives after it cannot bring back the old version.
- Errors: 401 stops polling and shows nothing (ADR-014); 404 shows "Ticket not found"; 409 of either kind reloads the ticket at once as a new numbered request. No automatic retry: the agent sees the other agent's change first and decides whether the action is still needed. Any other error changes no thread state.

Controls (in the header, under the assignee):
- Status: one button, "Close ticket" when the status is not CLOSED (TR-07) and "Reopen ticket" when it is CLOSED (TR-08), sending CLOSED or OPEN. No other manual transition exists.
- Assignment: a `mat-select` labelled "Assignee" with the agents from FR-13 in server order (NFR-05); the caller's entry reads "<name> (you)" by `id`, as in §2. Its value is the applied ticket's `assignee.id`, or empty when the ticket is unassigned. There is no empty option: unassigning is not supported (BR-10). If the assignee is not in the loaded list, an option for it is added from `ticket.assignee`, so the select never contradicts the header.
- Choosing an agent sends the assignment at once; "assign to me" is choosing one's own entry. Choosing the selected option again emits nothing (`mat-select`, §2), so the UI never sends the no-op.
- The select always shows the applied ticket's assignee: after an error or a stale success, the agent's choice does not stay in it. While the assignment is pending, the disabled select shows the agent's choice; it shows the applied assignee once the response arrives (planning question of step 8d).
- The option added for an assignee missing from the list goes last, after the agents in server order, so the server order stays untouched (planning question of step 8d).
- The agent list is loaded once when the page opens, alongside the first ticket request and independently of it. If it fails, the select is disabled, "Cannot load agents" is shown next to it, and there is no retry until the page is opened again; the status button and the composer work as usual. Before the list answers, the select is enabled with the options it has (at most the applied assignee); choosing that one again sends nothing (planning question of step 8d).

One change at a time:
- A post (§3), a status change and an assignment share one pending state. While any of them is pending, "Send", the status button and the select are disabled; the message field stays editable. Each handler also ignores calls while a change is pending (a double click). This extends the disabled rule of "Send" in §3.
- The pending state ends with the action's own response, as for a post. After a 409 the controls are enabled again while the reload is pending; the reload is not part of the pending state (planning question of step 8d).
- Reason: a post raises the version on the server without sending one, so a status change sent during a post would get a 409 the agent caused themselves. A 409 must mean that someone else changed the ticket.

Errors of a status change or an assignment:
- Shown as `toProblem().detail` with `role="alert"` next to the controls, separately from the composer error, until the next status change or assignment starts. A 401 shows nothing.
- A 409 shows the server's detail and reloads (above). A 400 from the assignment can only come from an agent who lost the role, which the application cannot do; it shows the generic detail.

### Tests
Step 8a, against the real Postgres with a rollback per test, as `AgentCustomerControllerTest`. Committed users (demo accounts) may exist, so assertions look only at the users the test created:
- the caller is listed; another agent is listed; a customer is not listed;
- each item has exactly the fields `id` and `name`;
- own items are in name order: names share a prefix and differ in one uppercase ASCII letter, so the expected order is the same in any collation; they are created in reverse name order, so id order differs from name order;
- agents with the same name are in ascending id order: at least six of them, as for every tie-break test (`backend/CLAUDE.md`, step 5e);
- no token → 401; a customer token → 403;
- `OpenApiIntegrationTest`: a row for FR-13 (`get /api/agent/agents`, tag "Agents", 200, `401` and `403`, secured, no parameters).

Mutations, each killed by the test named above: the role condition removed (the customer appears); `u.id` ascending changed to descending (same-name agents swap); `u.name` changed to `u.id` (name order breaks); `email` added to `AgentRef` (exact fields). The secondary order `u.id` removed is run three times: Postgres does not guarantee the order of tied rows, but it can return them in id order by accident. If it survives every run, that is recorded as a finding, not covered by a test that passes either way.

Result of step 8a: mutations 1–4 were each killed by their own test only. The removed `u.id` survived three of three runs: Postgres returned the six tied agents in id order. Why it keeps that order was not investigated. No test was added.

Step 8b: Vitest with `provideHttpClientTesting` and `HttpTestingController`, `MemoryStorage` per TestBed (ADR-015). Query parameters are checked on `request.urlWithParams`, so their order and repetition are visible. Required cases:
- API service: each method calls the right URL; the Active filter sends `status=OPEN&status=ANSWERED&status=CUSTOMER_REPLIED`; an empty status list sends no `status`; `unassigned=false` or absent sends no `unassigned`; `customerId` `'9007199254740993'` is sent unchanged (a conversion to a number would send `...992`).
- Filter function: every status key and every assignee key gives the documented filter; `customerId` is passed through.
- Queue: the first request uses Active and Anyone; choosing All sends no `status`; a click on the checked toggle sends nothing; changing a filter while a request is pending cancels it (`TestRequest.cancelled`) and shows only the new response; Retry repeats the current filters; the spinner is labelled "Loading tickets"; a `null` assignee shows "Unassigned" and a `null` reference number an empty cell; rows contain no links.
- Assignee select, through the real `mat-select` (opened with a click, options read from the overlay): the options are Anyone, Unassigned and the agents in server order; the caller's entry has "(you)" and no other one does; Unassigned sends `unassigned=true`; an agent sends `assigneeId=<id>`; choosing the selected option again sends nothing (this pins library behavior; there is no line of ours to mutate); an agent list error shows "Cannot load agents" and only the two fixed options, and the queue still loads.
- Customer's tickets: on the route `/staff/customers/9007199254740993` the request carries `customerId=9007199254740993` (a conversion to a number would send `...992`); the first request sends no `status`; the heading shows the name and email from the response; it keeps them after a filtered empty response; the Customer column is hidden; an empty response with the default filters and a 400 both show "No tickets for this customer", the heading link to `/staff/customers` and no Retry; an empty filtered response shows "No tickets match these filters".
- Summary: the columns and the server order; the name links to `/staff/customers/<id>`; the spinner is labelled "Loading customers"; the empty text; an error with Retry.
- Shell: the links "Queue" and "Customers", the user's name, and "Log out" calls `logout()`.
- Routes: the three paths resolve to their components under `StaffShell`.
- The customer zone specs pass unchanged after the move to `shared/ticket/`.

Tracers before mutations: a failing `it()` in a staff spec, and a top-level `throw` in every module that is mutated (`agent-api.ts`, the filter function's module, `ticket-queue.ts`). Every mutation type-checks (for example `String(Number(id))`), so it fails by behavior and not by a compile error. Mutations, each killed by the test named above:
1. `switchMap` → `mergeMap` in the queue (the cancelled request is not cancelled);
2. the guard against a click on the checked toggle removed;
3. a: CLOSED added to Active; b: ANSWERED dropped from Active (exact parameters);
4. Unassigned mapped to no parameter;
5. a: the "(you)" condition removed, so the mark is never shown; b: the comparison inverted;
6. the default on a customer's page changed to Active;
7. `customerId` converted with `Number(...)`: a in `agent-api.ts` (killed by the API test with the large id), b where `ticket-queue.ts` reads the route parameter (killed by the customer's page test with the large id; a small id would let it survive);
8. the heading taken from the latest response instead of kept;
9. a 400 on a customer's page shown as the generic error with Retry;
10. an agent list error turned into a queue error.

Build: `npx ng build`. The initial bundle was expected to stay at 506.92 kB, since no initial code changes; this expectation was written without a build and was wrong (see the result below). `shared/ticket/` and the Material modules used by both zones go into lazy chunks. If the initial size changes, it is measured against a baseline build of the previous commit (`git worktree`, `--stats-json`) before any fix, as in ADR-015.

Result of step 8b:
- Tests: 219 in 22 files, 52 of them new; the customer zone specs are unchanged. The tracers (a failing `it()`, and a top-level throw in `agent-api.ts`, `queue-filter.ts` and `ticket-queue.ts`) each failed the run.
- Mutations: 13 runs (1, 2, 3a, 3b, 4, 5a, 5b, 6, 7a, 7b, 8, 9, 10), all killed by their named tests, none survived. Extra failures had the same cause: in 3a and 3b, the select tests whose exact URLs begin with the Active parameters; in 5b, two tests whose helper finds an option by its text; in 6, the empty-with-defaults text. Mutation 9 was first killed only by a `TypeError` on the missing message, so the test did not observe the generic error; the test now checks first that there is no alert and no Retry, and the rerun failed on the alert assertion.
- Build: the initial total grew from 506.92 kB to 517.49 kB. No file of `src/app` is in the initial bundle. Measured like for like (both builds without the chunk optimization pass, below): +10,553 bytes of JavaScript, of which 11 rxjs modules new to the initial bundle (+3,468, the `asap` and `animationFrame` schedulers, `ConnectableObservable`, `refCount` and their helpers), growth inside modules already there (+7,663, of it `@angular/core/fesm2022/core.mjs` +7,036), and glue −578. Which exports the lazy zones pull into those modules was not attributed.
- The chunk optimization pass: `@angular/build` v22.2.5 runs a Rolldown pass over optimized scripts when esbuild produces at least three lazy JavaScript chunks (`src/utils/environment-options.ts:190-203`, default threshold 3, `NG_BUILD_OPTIMIZE_CHUNKS=false` turns it off; `src/builders/application/execute-build.ts:246-258`). Step 8b adds the third lazy chunk (the one shared by both zones), so the pass now runs by default: it merges the initial chunks into one `main` file, and the per-module sizes in its metafile cannot be compared with a build without the pass. The total barely changes: 517.49 kB with the pass, 517.47 kB without it.
- Manual checks: live responses of `/api/agent/tickets`, `/api/agent/customers` and `/api/agent/agents` match the types (`assignee` present and `null` for an unassigned ticket); the queue filters, the summary and a customer's page, including a reload, an unknown id and a non-numeric id, behaved as decided. The error paths (agent list failure, queue error with Retry) were not checked by hand; they are covered by tests only.

Step 8c: Vitest with `provideHttpClientTesting`, `HttpTestingController`, `MemoryStorage` per TestBed, fake timers and a controlled `document` (ADR-015). Required cases:
- API service: `ticket('9007199254740993')` and `postMessage(...)` call the right URLs with the id unchanged (a conversion to a number would send `...992`); a URL-unsafe id is encoded; the post body is exactly `{ body }`.
- Store: every polling, sequence, visibility, destroy and error case of the customer store spec (ADR-015, Tests), against `AgentApi`; a post 409 sends a reload.
- Thread page: the route `/staff/tickets/9007199254740993` requests that id; the header shows the customer name as a link to `/staff/customers/<id>` and the email; "Unassigned" for `null`; "Assigned to <name> (you)" only for the caller; after a successful reply to an unassigned ticket the header shows the new status and assignee; each message shows "<name> · Customer" or "<name> · Agent", and the page has no "You"; "Ref." is not shown for `null`; the spinner is labelled "Loading conversation"; a first-load 5xx shows the detail and "Retry"; "Ticket not found" links to `/staff`.
- Composer, through the real submit button where form state matters: double submit sends one request (the handler is called directly); an error keeps the text; success clears it, also when the response is stale; a 409 shows the detail, keeps the text and reloads; a post 401 keeps the text and shows nothing; boundary 4000/4001, and 4000 characters plus a trailing space are invalid; a body of only U+00A0 is valid and sent; a body of only U+001C is invalid; the field never enters the error state.
- CLOSED: "Send" is disabled and the hint is shown only for CLOSED; a poll that brings CLOSED keeps the typed text and disables "Send"; a poll that brings OPEN again enables it.
- Queue: the subject cell links to `/staff/tickets/<id>` on both queue pages.
- Routes: `tickets/:id` resolves to `AgentTicketThread` under `StaffShell`.
- The customer zone specs pass unchanged; the moved `java-whitespace.spec.ts` is unchanged.
- Parity with the customer thread spec, for the rules this section copies from ADR-015 §6 and §8: the typed body is sent unchanged; the count "0 / 4000" and the typed length; editing the text clears the post error; a server 400 detail under the composer; "Cannot refresh the conversation" after a failed poll; a poll in flight shows no spinner; `<b>x</b>` is rendered as text; a server 400 or 500 detail is shown after a submit through the real button, with `role="alert"`.

Tracers before mutations: a failing `it()` in a staff spec, and a top-level `throw` in every module that is mutated (`agent-api.ts`, `agent-thread-store.ts`, `agent-ticket-thread.ts`, `ticket-queue.ts`). Every mutation type-checks. Mutations, each killed by the test named above:
1. the sequence check removed in `apply` (a stale poll overwrites the newer thread);
2. the stale 401 moved inside the sequence check (a stale 401 no longer stops polling);
3. the hidden-tab check removed from scheduling;
4. the 409 reload after a post removed;
5. the post success clears the text only when its response is applied;
6. the CLOSED condition removed from the disabled state of "Send";
7. the "(you)" comparison of the assignee inverted;
8. the ticket id converted with `Number(...)`: a in `agent-api.ts`, b where the page reads the route parameter (both killed only with the large id);
9. the subject link in the queue built from the customer id instead of the ticket id.

Build: `npx ng build`. No size is predicted. The initial and lazy sizes are reported; if the initial bundle changes, it is measured against a baseline build of the previous commit (`git worktree`, `--stats-json`, both sides with the same `NG_BUILD_OPTIMIZE_CHUNKS`) before it is accepted.

Manual checks after the tests: open a ticket from the queue and from a customer's page; a reply to an unassigned ticket shows ANSWERED and "Assigned to ... (you)"; an agent reply in the agent thread appears in the customer thread within about 4 seconds, and a customer reply in the agent thread likewise; a ticket closed through Swagger disables "Send" after the next poll and keeps the text; a reload of the page; an unknown id and a non-numeric id show "Ticket not found".

Result of step 8c:
- Tests: 290 in 24 files, 71 of them new (4 API, 24 store, 41 page, net 1 queue, 1 route). The customer zone changed only one import line in `ticket-thread.ts` and in `new-ticket.ts`; its specs are unchanged, and the moved helper and its spec are byte-identical. The tracers (a failing `it()`, and a top-level throw in each of the four mutated modules) each failed the run.
- Mutations: 10 runs (1–7, 8a, 8b, 9), all killed by the named tests, which observe the effect; none survived. Mutation 2 is killed by "a stale 401 still stops polling" alone. In 8a and 8b the killer leaves the request to `...992` open, so `verify()` in `afterEach` throws and later tests in the same worker fail with "Cannot configure the test module when the test module has already been instantiated" (43 and 36 failures); without the killer test those files pass, so the extra failures are collateral, not kills.
- Build: the initial total went from 517.49 kB to 517.43 kB. Measured like for like (both builds with `NG_BUILD_OPTIMIZE_CHUNKS=false`): −295 bytes, of which +75 bytes in 21 modules (the largest `@angular/material/input` +32, `@angular/core` `_pending_tasks-chunk` +31, `@angular/cdk/text-field` +12; not attributed per export) and −370 bytes of glue, because the build has one initial chunk fewer. The same 13 files of `src/` are in the initial bundle on both sides, none from `features/` or `shared/`. Lazy: `staff-routes` 54.45 → 63.31 kB, the chunk shared by both zones 114.09 → 114.45 kB (`shared/text/java-whitespace.ts` is in it), `client-routes` 47.96 → 47.66 kB.
- Manual checks: all six passed. A ticket opens from the queue and from a customer's page, with the header, the messages and no "You" as decided; a first reply to an unassigned ticket shows Answered and "Assigned to Alice Agent (you)" at once; an agent reply appears in the customer thread and a customer reply in the agent thread within about 4 seconds (two windows side by side, both visible); a close through Swagger by another agent disables "Send" after the next poll, keeps the typed text and shows the hint, and a reopen enables "Send" again; a reload of the thread page loads it again and polls about every 4 seconds without overlap; an unknown id (404) and a non-numeric id (400) show "Ticket not found" with one request each and no polling.

Step 8d: the same tools as step 8c; the select through the real `mat-select` overlay (§2). Required cases:
- API service: `changeStatus` and `assign` with the id `9007199254740993` call the right URLs with the id unchanged; the bodies are exactly `{ status, version }` and `{ assigneeId, version }`.
- Store: an action sends the version of the latest applied ticket (after a poll raised it, the new one); a successful action is applied; a poll that started before an action and arrives after it is ignored; a stale action success completes but is not applied; a 409 of either detail sends a reload; a 404 shows not found and stops polling; a 401 stops polling; a 5xx changes no thread state.
- Status button: "Close ticket" for OPEN, ANSWERED and CUSTOMER_REPLIED, "Reopen ticket" for CLOSED; a click sends CLOSED or OPEN with the applied version; after a successful reopen the header shows Open and "Send" is enabled with valid text.
- Assignee select: the options are the agents in server order with "(you)" only on the caller's entry; the selected option is the applied assignee, none for an unassigned ticket; an assignee missing from the list still gets an option; choosing an agent sends their id with the applied version and the header shows the new assignee; choosing the selected option sends nothing (pins library behavior); after a 409 the select shows the applied assignee, the detail is shown and the ticket reloads; an agent list error disables the select and shows "Cannot load agents", while the status button still works.
- One change at a time: while a post is pending the status button and the select are disabled; while a status change is pending "Send" and the select are disabled; while an assignment is pending "Send" and the status button are disabled; the message field stays editable; a double call of each handler sends one request (handlers called directly).
- Action errors: the detail is shown next to the controls with `role="alert"` and stays until the next action starts; a 401 shows nothing; a post error is still shown under the composer, not next to the controls.

Tracers as in step 8c, in every mutated module. Every mutation type-checks. Mutations, each killed by the test named above:
1. an action sends the version of the first loaded ticket instead of the latest applied one;
2. the 409 reload after an action removed;
3. the sequence check skipped for action responses (a stale action success overwrites the newer thread);
4. the pending state ignored by the status button's disabled state;
5. the pending guard removed from the assignment handler;
6. the option for an assignee missing from the list not added;
7. the select keeping the agent's choice after a 409 instead of the applied assignee;
8. the status mapping inverted (the button on a CLOSED ticket sends CLOSED);
9. an agent list error also disabling the status button;
10. the ticket id converted with `Number(...)` in `changeStatus` or `assign` (killed only with the large id).

Build: `npx ng build`. No size is predicted; if the initial bundle changes, it is measured against a baseline build as in step 8c.

Manual checks after the tests: close and reopen a ticket from the thread, with the composer following the status; assign a ticket to another agent and back to oneself, with the header and the select in step; a change made through Swagger after the last poll makes the next action get the "data was changed" 409, the detail and a reload; another agent closing the ticket after the last poll makes "Close ticket" get a 409 and a reload that shows the ticket closed; the controls are disabled while a slow post is pending (DevTools throttling); a ticket assigned to an agent missing from the list is not possible in the demo data and is covered by tests only.

Result of step 8d:
- Tests: 344 in 24 files, 54 of them new (4 API, 20 store, 30 page). `staff.routes.spec.ts` answers the agent list request in its thread route test (one line, same count). The customer zone is unchanged. The planning questions above each have a test. The tracers (a failing `it()`, and a top-level throw in each of the three mutated modules) each failed the run.
- Mutations: 11 runs (1–9, 10a, 10b), all killed by the named tests, which observe the effect; none survived. Mutation 7 is killed by the select's trigger text, in a 409 test whose reload brings the same assignee, so the `[value]` binding cannot hide a missing reset; the 5xx and stale-success cases kill it too. In mutations 4 and 7 a request left open makes `verify()` throw, and later tests in the same worker fail with "Cannot configure the test module…"; reruns without the killing test showed no such failures (for mutation 7 only its other two killing tests failed), so those are collateral. The API tests match every request and assert the URL list, so mutations 10a and 10b fail an assertion and leave nothing open.
- The page resets the select through `viewChild(MatSelect)` and its `value` setter, which emits no `selectionChange`. Two guards cannot be reached from the UI, because the controls exist only for a loaded ticket: the store's action returns `EMPTY` and the page's status handler returns when the ticket is not loaded. They are implementation choices without mutations.
- Build: the initial total went from 517.43 kB to 517.47 kB. Measured like for like (both builds with `NG_BUILD_OPTIMIZE_CHUNKS=false`): +36 bytes, all of it chunk glue (the shared initial chunk exports 178 names instead of 174); the module bytes in the initial bundle are identical. Lazy: `staff-routes` 63.31 → 66.45 kB, the chunk shared by both zones 114.45 kB unchanged, `client-routes` 47.66 → 47.67 kB.
- Manual checks: all five that the demo data allows passed. Close and reopen from the thread, with the composer following the status; an assignment to Bob Agent and back, with the header and the select in step and no request when the selected option is chosen again; a change by another agent between two polls made "Close ticket" get the "data was changed" 409, the detail and a reload; another agent closing the ticket between two polls also gave the "data was changed" 409, not the transition one, and the reload showed the ticket closed; during a slow post (DevTools throttling) the status button, the select and "Send" were disabled and the field stayed editable.
- The transition 409 cannot be reached from a stale page: FR-11 checks the version before the transition, and another agent's change always raises the version. With the current version the button always sends an allowed transition. The page handles both kinds of 409 the same way, so nothing changes in the code; the expectation in the manual checks above was corrected.

### Consequences
- Two agents with the same name look the same in the selector and the filter. Demo accounts have unique names; showing the email would need a requirement change.
- The order depends on the database collation, so tests never compare the whole response with an order computed in Java.
- The tie-break by id is required by NFR-05 but not guarded by a test: removing it changes nothing observable on today's database (step 8a). It stays in the query.
- An agent created after the client loaded the list does not appear until it is loaded again; when the client loads it is decided in steps 8b and 8d.
- Step 8b loads the agent list each time a queue page opens, so a new agent appears after the page is opened again. Step 8d decides it for the assignment selector.
- The initial bundle grows when a lazy zone uses more of a library that the initial code already imports (step 8b: +10.55 kB from `@angular/core` and rxjs, with no application code moved). Accepted: 517.49 kB of the 550 kB warning budget.
- Bundle comparisons from step 8b on build both sides with the same `NG_BUILD_OPTIMIZE_CHUNKS` setting, `false` for a comparison per module; the setting is passed only to the measuring command, never written into the configuration.
- Filters reset when the page is opened again: Active and Anyone in the queue, All and Anyone on a customer's page. The URL keeps no filter (as ADR-015 §7).
- With string keys, the select shows the chosen option in its trigger, and Active and All stay distinct. The cost is one mapping function, which is tested on its own.
- ADR-015 §8 ("labels are defined in one place in the zone") and §2 (types in `features/client/customer-ticket.ts`) now hold for both zones through `shared/ticket/`; `customer-ticket.ts` keeps the customer-only types.
- A customer whose tickets are all closed still gets the heading on their page, because the default is All. If the agent changes a filter before the first response arrives, the first response may be empty and the heading stays "Customer tickets" until a response with rows is applied.
- The agent zone has its own copy of the polling rules of ADR-015 §4 (step 8c). A fix in one store must be checked against the other; the two specs cover the same cases.
- An agent's own messages are not marked in the thread, and two agents with the same name look the same there. An author id in FR-09 would allow a reliable "(you)".
- A CLOSED ticket keeps the composer disabled until the agent reopens it with "Reopen ticket" (step 8d).
- One pending change at a time: on a slow network the agent waits for a post before closing or reassigning. The message field stays editable meanwhile.
- After a 409 the agent repeats the action by hand when it is still needed; nothing is retried automatically.
- The transition 409 of FR-11 is not reachable from the UI (step 8d); it is handled like the other 409 in case the backend order of checks changes.
- The agent list for the select is as fresh as the page; a new agent appears after the thread is opened again. The current assignee is always selectable, even when missing from the list.
- A 400 from the assignment shows the generic "Validation failed."; the UI offers only agents, so it can occur only if an agent lost the role, which the application cannot do.

### Alternatives considered
- Collecting agents from the `assignee` fields of queue responses: no backend change, but misses agents without tickets and changes with the filter.
- Only "Assign to me" and the filters All / Unassigned / Mine: narrows FR-12 and BR-10.
- A generic `GET /api/agent/users?role=AGENT`: a wider API surface (other roles, more filters) for one use.
- The endpoint in `ticket/` next to FR-08: it reads no tickets.
- Including the email in each item: more personal data in every response for a case the demo data does not have.
- Active as the default on a customer's page too, with a separate unfiltered request for the heading: one more request and two responses that can arrive in either order.
- The customer's name passed in router state from the summary: lost after a reload or a direct link.
- `null` for Anyone or All with `canSelectNullableOptions` on the select: works for the select, but the status filter has two choices that send no single status, and `null` cannot tell them apart.
- `mat-select` for the status filter as well: hides the six choices behind a click, and the queue filter is the one an agent changes most.
- A click handler on summary rows instead of a link in the name cell: no keyboard focus and no "open in a new tab".
- Separate components for the queue and a customer's tickets: two copies of the filters, the loading and the states.
- A shared polling core in `shared/ticket/`, configured with how to load the ticket and with one method for actions that return it: one implementation of the polling rules, but it changes the finished customer store, and step 8d needs actions the customer zone never uses.
- "(you)" on messages by comparing the author's name with the caller's: marks another agent's message when two agents share a name.
- Adding `author.id` to the FR-09 response in step 8c: a backend change and a contract change inside a frontend step.
- Importing `java-whitespace.ts` from `features/client` into the agent zone: one zone depending on another. A copy in the agent zone: two implementations of backend rules that must stay identical.
- Hiding the composer on a CLOSED ticket: a poll that brings CLOSED would remove the field with the typed text.
- Leaving "Send" enabled on a CLOSED ticket and relying on the 409: the agent learns about the close only after trying.
- Retrying an action automatically with a fresh version after a 409: overwrites another agent's change the agent has not seen, which is what optimistic locking prevents.
- Showing a 409 detail without a reload: the header stays stale until the next poll, and a second click gets the same 409.
- An "Assign to me" button next to the select: two controls with one effect for the most common choice, and twice the tests.
- A select with an "Assign" confirmation button: an extra click and a chosen-but-not-applied state that a poll can overwrite.
- Disabling only the control whose request is pending: a status change during a post gets a 409 the agent caused themselves.
- Queuing a second action after the first: it is sent after a change the agent had not seen when clicking.
- Loading the agent list when the select is opened, or caching it across pages: a spinner and an error inside the overlay, or a list that stays stale until the application reloads.