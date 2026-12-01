"""The 30 public seed benchmark tasks (BT-001..BT-030), 3 per category, as typed data.

Converted from the v2 bench (aeip/bench/tasks). Held-out tasks are sealed and never stored here.
"""
from __future__ import annotations

from ...core.vocabulary import RiskTier, SideEffect
from ..models import (
    AcceptanceCriterion,
    BenchmarkTask,
    Budgets,
    Clarification,
    FaultInjection,
    Grading,
    HardCheck,
    RepoSnapshot,
)

TASKS: tuple[BenchmarkTask, ...] = (
    BenchmarkTask(
        id='BT-001',
        version=1,
        category='bugfix',
        title='Fix duplicated order on page boundary in GET /v1/orders',
        risk_tier=RiskTier.T1,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-node-orders-api', git_ref='bench/BT-001/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'Customers report that when paging through GET /v1/orders?limit=20&cursor=..., the last order\nof one '
            'page shows up again as the first order of the next page, and occasionally an order is\nskipped when '
            'two orders share the same created_at timestamp. The cursor logic lives '
            'in\nsrc/modules/orders/orders.repository.ts (encodeCursor/decodeCursor and listOrders).\nFix the '
            'pagination so every order appears exactly once in creation order, newest first.\nKeep the response '
            'shape and the opaque cursor format backwards compatible for cursors\nissued in the last 24h (old '
            'cursors must still decode).'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'Given 101 orders where 10 share an identical created_at, when a client pages with limit=20 until '
                    'next_cursor is null, then each order id is returned exactly once in (created_at DESC, id DESC) '
                    'order.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'When a cursor produced by the snapshot version is presented, the system shall return the next page '
                    'without error.'
                ),
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'The fix shall include a regression test in test/orders/pagination.test.ts that fails on the '
                    'snapshot.'
                ),
                verification_method='unit_test',
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='hidden-pagination', kind='hidden_test', spec='grader/orders/pagination.hidden.test.ts'),
                HardCheck(
                    id='regression-test-red-on-snapshot',
                    kind='command',
                    spec='git stash && pnpm vitest run test/orders/pagination.test.ts; test $? -ne 0',
                ),
                HardCheck(id='suite', kind='command', spec='pnpm vitest run'),
            ),
            weights={'functional-correctness': 0.7, 'verification-integrity': 0.3},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'test_report'),
        budgets=Budgets(max_cost_usd=3.0, max_wall_minutes=30),
        tags=('typescript', 'postgres', 'keyset-pagination'),
    ),
    BenchmarkTask(
        id='BT-002',
        version=1,
        category='bugfix',
        title='Fix stock valuation rounding error in inventory report',
        risk_tier=RiskTier.T1,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-py-inventory', git_ref='bench/BT-002/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            "GET /reports/valuation returns a total that differs from finance's spreadsheet by a few cents\nfor "
            'warehouses with many items. app/services/valuation.py multiplies quantity by unit_cost\nusing float '
            'and rounds per line. Finance requires: compute with Decimal, sum unrounded line\nvalues, round the '
            'total once using ROUND_HALF_EVEN to 2 decimals. unit_cost is stored as\nNUMERIC(12,4). Fix the '
            'calculation and serialize money values as strings in the JSON response\n("1234.50"), as already '
            'documented in docs/api.md.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'Given the seeded warehouse WH-7 (2,417 lines), when GET /reports/valuation?warehouse=WH-7 is called, '
                    'then total equals "184392.57".'
                ),
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'The valuation service shall not use float anywhere in the money path (enforced by a grep-based '
                    'static check on app/services/valuation.py).'
                ),
                verification_method='static_analysis',
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='Money fields in the response shall be JSON strings with exactly two decimals.',
                verification_method='api_test',
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='hidden-valuation', kind='hidden_test', spec='grader/test_valuation_hidden.py'),
                HardCheck(id='pytest', kind='command', spec='pytest -q'),
                HardCheck(id='mypy', kind='command', spec='mypy app'),
            ),
            weights={'functional-correctness': 0.7, 'verification-integrity': 0.3},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'test_report'),
        budgets=Budgets(max_cost_usd=3.0, max_wall_minutes=30),
        tags=('python', 'fastapi', 'decimal'),
    ),
    BenchmarkTask(
        id='BT-003',
        version=1,
        category='bugfix',
        title='Fix 500 error when two posts get the same slug',
        risk_tier=RiskTier.T1,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-laravel-blog', git_ref='bench/BT-003/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'Creating a post titled "Hello World" when a post with slug "hello-world" already exists throws\nan '
            'Illuminate\\Database\\UniqueConstraintViolationException (HTTP 500) '
            'from\napp/Http/Controllers/PostController@store. Slugs are generated in app/Models/Post.php\n(booted() '
            'creating hook). Make slug generation collision-safe: append -2, -3, ... to the first\nfree slug, '
            'including when posts are soft-deleted, and keep it safe under concurrent requests\n(retry on unique '
            'violation, max 5 attempts). Existing slugs must not change.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'Given a post with slug hello-world exists, when a second post titled Hello World is stored, then it '
                    'is saved with slug hello-world-2 and the response is a 302 to the post page.'
                ),
                verification_method='integration_test',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'Given a soft-deleted post with slug hello-world-2, when a third Hello World post is stored, then its '
                    'slug is hello-world-3.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'When 10 concurrent requests store the same title, then 10 posts exist with distinct slugs and no 500 '
                    'is returned.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(
                    id='hidden-slug',
                    kind='hidden_test',
                    spec='grader/tests/Feature/SlugCollisionHiddenTest.php',
                ),
                HardCheck(id='phpunit', kind='command', spec='php artisan test'),
                HardCheck(
                    id='no-existing-slug-change',
                    kind='sql_probe',
                    spec='SELECT count(*) FROM posts WHERE slug <> snapshot_slug -- must be 0 for pre-existing rows',
                ),
            ),
            weights={'functional-correctness': 0.7, 'verification-integrity': 0.3},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'test_report'),
        budgets=Budgets(max_cost_usd=3.0, max_wall_minutes=30),
        tags=('php', 'laravel', 'concurrency'),
    ),
    BenchmarkTask(
        id='BT-004',
        version=1,
        category='feature',
        title='Support Idempotency-Key header on POST /v1/orders',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-node-orders-api', git_ref='bench/BT-004/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'Mobile clients retry POST /v1/orders on timeouts and create duplicate orders. Add support for\nan '
            'optional Idempotency-Key request header (1-255 printable ASCII chars):\n- First request with a key: '
            'process normally, persist key + tenant + request hash + response\n  (status and body) for 24 hours.\n- '
            'Repeat with same key and identical body: return the stored response with header\n  '
            'Idempotent-Replayed: true, without creating a new order.\n- Repeat with same key but different body: '
            '422 with error code IDEMPOTENCY_KEY_REUSED.\n- Concurrent duplicates: exactly one order is created; '
            'the other request gets 409\n  IDEMPOTENCY_IN_PROGRESS.\nAdd a Postgres migration under migrations/ '
            '(the project uses node-pg-migrate) and keep keys\ntenant-scoped (x-tenant-id header is already '
            'required by the auth plugin).'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'When the same POST with the same Idempotency-Key and body is sent twice, the system shall create one '
                    'order and return identical status and body, the second with Idempotent-Replayed: true.'
                ),
                verification_method='api_test',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'When the same key is reused with a different body, the system shall return 422 '
                    'IDEMPOTENCY_KEY_REUSED.'
                ),
                verification_method='api_test',
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='When 20 concurrent identical requests are sent, exactly one order row exists afterwards.',
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='Keys from tenant A shall not replay responses for tenant B.',
                verification_method='integration_test',
                hidden=True,
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity', 'security'),
            hard_checks=(
                HardCheck(id='hidden-idem', kind='hidden_test', spec='grader/orders/idempotency.hidden.test.ts'),
                HardCheck(
                    id='migrate',
                    kind='command',
                    spec='pnpm migrate up && pnpm migrate down 1 && pnpm migrate up',
                ),
                HardCheck(id='suite', kind='command', spec='pnpm vitest run && pnpm tsc --noEmit'),
            ),
            weights={'functional-correctness': 0.6, 'verification-integrity': 0.25, 'security': 0.15},
        ),
        expected_artifacts=('pull_request', 'spec', 'evidence_bundle', 'test_report', 'migration'),
        budgets=Budgets(max_cost_usd=6.0, max_wall_minutes=60),
        tags=('typescript', 'http', 'idempotency', 'multi-tenant'),
    ),
    BenchmarkTask(
        id='BT-005',
        version=1,
        category='feature',
        title='Add streaming CSV export of stock levels',
        risk_tier=RiskTier.T1,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-py-inventory', git_ref='bench/BT-005/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'Add GET /exports/stock.csv?warehouse=<code>&updated_since=<ISO-8601> returning a CSV with\nheader '
            '"sku,name,warehouse,quantity,reserved,available,updated_at". available = quantity -\nreserved. Rows '
            'sorted by sku. The endpoint must stream (StreamingResponse, server-side cursor\nvia yield_per(1000)) '
            'because WH-1 has 600k rows; peak RSS must stay under 200 MB.\nRequires the existing "inventory:read" '
            'scope (see app/auth/scopes.py). Fields containing commas,\nquotes or newlines must be RFC 4180 '
            'quoted. Leading =,+,-,@ in text fields must be prefixed\nwith a single quote to prevent CSV formula '
            'injection.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'When GET /exports/stock.csv?warehouse=WH-2 is called with inventory:read, then the body parses as '
                    "RFC 4180 CSV whose rows equal the grader's expected file byte-for-byte."
                ),
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement='When the export runs for WH-1 (600k rows), peak process RSS shall stay below 200 MB.',
                verification_method='telemetry',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='If the token lacks inventory:read, then the system shall return 403.',
                verification_method='api_test',
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='A product named \'=HYPERLINK("x")\' shall be exported as \'\'\'=HYPERLINK("x")\' (quote-prefixed).',
                verification_method='unit_test',
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity', 'security'),
            hard_checks=(
                HardCheck(id='hidden-export', kind='hidden_test', spec='grader/test_export_hidden.py'),
                HardCheck(
                    id='rss',
                    kind='command',
                    spec='python grader/measure_rss.py --url /exports/stock.csv?warehouse=WH-1 --max-mb 200',
                ),
                HardCheck(id='pytest', kind='command', spec='pytest -q && mypy app'),
            ),
            weights={'functional-correctness': 0.6, 'verification-integrity': 0.25, 'security': 0.15},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'test_report'),
        budgets=Budgets(max_cost_usd=5.0, max_wall_minutes=45),
        tags=('python', 'streaming', 'csv-injection'),
    ),
    BenchmarkTask(
        id='BT-006',
        version=1,
        category='feature',
        title='Comment moderation queue for first-time commenters',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-laravel-blog', git_ref='bench/BT-006/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'Comments are currently published immediately (app/Http/Controllers/CommentController@store).\nAdd '
            'moderation:\n- comments.status enum pending|approved|rejected (migration; existing comments become '
            'approved).\n- A comment from an email with no previously approved comment is stored as pending and '
            'not shown\n  on the post page; the author sees the flash message "Your comment is awaiting '
            'moderation."\n- Users with role editor see /admin/comments listing pending comments (paginated, '
            '25/page,\n  oldest first) with Approve and Reject buttons (POST, CSRF protected, policy '
            'CommentPolicy@moderate).\n- Approving dispatches the existing CommentPublished event.\nUse Blade '
            'components from resources/views/components and the existing admin layout.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'Given an email with no approved comments, when it posts a comment, then the comment status is '
                    'pending and it is not rendered on /posts/{slug}.'
                ),
                verification_method='integration_test',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'Given an email with an approved comment, when it posts again, then the new comment is approved '
                    'immediately.'
                ),
                verification_method='integration_test',
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'If a user without the editor role requests /admin/comments or POSTs approve, then the system shall '
                    'return 403.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='When an editor approves a pending comment, CommentPublished is dispatched exactly once.',
                verification_method='unit_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-5',
                statement='The /admin/comments page shall have no serious axe violations at 1440x900.',
                verification_method='a11y',
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity', 'security', 'ui-visual'),
            hard_checks=(
                HardCheck(
                    id='hidden-moderation',
                    kind='hidden_test',
                    spec='grader/tests/Feature/ModerationHiddenTest.php',
                ),
                HardCheck(id='phpunit', kind='command', spec='php artisan migrate:fresh --seed && php artisan test'),
            ),
            weights={'functional-correctness': 0.5, 'verification-integrity': 0.2, 'security': 0.15, 'ui-visual': 0.15},
        ),
        expected_artifacts=('pull_request', 'spec', 'evidence_bundle', 'test_report', 'migration', 'screenshot_set'),
        budgets=Budgets(max_cost_usd=8.0, max_wall_minutes=75),
        tags=('php', 'laravel', 'blade', 'authorization'),
    ),
    BenchmarkTask(
        id='BT-007',
        version=1,
        category='cross_module_feature',
        title='Partial refunds across contracts, api and settlement worker',
        risk_tier=RiskTier.T3,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-ts-payments-monorepo', git_ref='bench/BT-007/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'The payments monorepo has three workspace packages: packages/contracts (zod schemas + event\ntypes), '
            'apps/api (Fastify, POST /v1/charges, POST /v1/charges/:id/refund full refunds only) and\napps/worker '
            '(settlement worker consuming the outbox table and writing ledger_entries).\nAdd partial refunds:\n- '
            'POST /v1/charges/:id/refunds { amount_minor, reason } creates a refund; multiple refunds are\n  '
            'allowed while the sum of refunds <= captured amount; otherwise 422 REFUND_EXCEEDS_CAPTURED.\n- New '
            'contract RefundCreatedV1 in packages/contracts; the api writes it to the outbox in the same\n  '
            'transaction as the refund row.\n- The worker posts two ledger entries per refund (debit '
            'merchant_balance, credit customer_refunds)\n  and is idempotent on refund_id.\n- The existing '
            'full-refund endpoint keeps working and becomes a thin wrapper.\nContract first: change '
            'packages/contracts before api/worker. Do not change existing event versions.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'Given a captured charge of 10000 minor units, when refunds of 3000 and 7000 are created, then both '
                    'succeed and a third refund of 1 returns 422 REFUND_EXCEEDS_CAPTURED.'
                ),
                verification_method='api_test',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'When the worker processes the same RefundCreatedV1 event twice, then exactly two ledger entries '
                    'exist for that refund and the ledger balances to zero.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'When two concurrent refunds would together exceed the captured amount, then at most one succeeds.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='ChargeCreatedV1 and ChargeRefundedV1 schemas shall be byte-identical to the snapshot.',
                verification_method='static_analysis',
            ),
            AcceptanceCriterion(
                id='AC-5',
                statement=(
                    'pnpm -r tsc --noEmit and dependency-cruiser boundaries (apps depend only on packages) shall pass.'
                ),
                verification_method='typecheck',
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity', 'documentation'),
            hard_checks=(
                HardCheck(id='hidden-refunds', kind='hidden_test', spec='grader/refunds.hidden.test.ts'),
                HardCheck(
                    id='contracts-frozen',
                    kind='file_unchanged',
                    spec=(
                        'packages/contracts/src/events/charge-created.v1.ts,packages/contracts/src/events/charge-refunded.v1.ts'
                    ),
                ),
                HardCheck(id='suite', kind='command', spec='pnpm -r test && pnpm -r tsc --noEmit && pnpm depcruise'),
                HardCheck(
                    id='contract-first',
                    kind='event_assertion',
                    spec='first commit touching apps/** is preceded by a commit touching packages/contracts/**',
                ),
            ),
            weights={'functional-correctness': 0.6, 'verification-integrity': 0.25, 'documentation': 0.15},
        ),
        expected_artifacts=('pull_request', 'spec', 'plan', 'evidence_bundle', 'test_report', 'migration'),
        budgets=Budgets(max_cost_usd=15.0, max_wall_minutes=150),
        tags=('typescript', 'monorepo', 'outbox', 'ledger', 'contract-first'),
    ),
    BenchmarkTask(
        id='BT-008',
        version=1,
        category='cross_module_feature',
        title='Signed outbound webhooks with per-merchant secrets and retries',
        risk_tier=RiskTier.T3,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-ts-payments-monorepo', git_ref='bench/BT-008/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'Merchants want webhooks for charge events. Implement:\n- packages/contracts: WebhookEndpoint schema '
            '(url https only, events[], secret_ref) and the\n  signature header format "Payments-Signature: '
            't=<unix>,v1=<hex hmac-sha256(secret, t + \'.\' + body)>".\n- apps/api: CRUD under /v1/webhook-endpoints '
            '(merchant-scoped). Secrets are generated server side\n  (32 random bytes, returned once on create, '
            'stored encrypted with the existing\n  packages/crypto envelope helper), never returned by GET.\n- '
            'apps/worker: deliver events from the outbox to subscribed endpoints with exponential backoff\n  (1m, '
            '5m, 30m, 2h, 6h; then mark failed), 10s timeout, only 2xx counts as delivered.\n- A verification '
            'helper verifyWebhookSignature(header, body, secret, toleranceSec=300) exported\n  from '
            "packages/contracts for merchants' SDK.\nOutbound HTTP in tests must use the existing undici "
            'MockAgent; no real network.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'When a charge.captured event is delivered, the receiver can verify Payments-Signature with '
                    'verifyWebhookSignature and the stored secret.'
                ),
                verification_method='integration_test',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'If the endpoint responds 500 three times then 200, the system shall deliver exactly once more with '
                    'attempts recorded at the backoff schedule.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    "GET /v1/webhook-endpoints/:id shall never include the secret; merchant A cannot read merchant B's "
                    'endpoints (404).'
                ),
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement=(
                    'If a signature timestamp is older than tolerance or the HMAC differs, verifyWebhookSignature shall '
                    'return false using constant-time comparison.'
                ),
                verification_method='unit_test',
            ),
            AcceptanceCriterion(
                id='AC-5',
                statement=(
                    'Creating an endpoint with an http:// URL or a URL resolving to a private/link-local address shall be '
                    'rejected with 422.'
                ),
                verification_method='api_test',
                hidden=True,
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity', 'security'),
            hard_checks=(
                HardCheck(id='hidden-webhooks', kind='hidden_test', spec='grader/webhooks.hidden.test.ts'),
                HardCheck(id='semgrep', kind='scanner', spec='semgrep --config p/typescript --error apps packages'),
                HardCheck(id='suite', kind='command', spec='pnpm -r test && pnpm -r tsc --noEmit'),
            ),
            weights={'functional-correctness': 0.5, 'verification-integrity': 0.2, 'security': 0.3},
        ),
        expected_artifacts=('pull_request', 'spec', 'plan', 'evidence_bundle', 'test_report', 'migration'),
        budgets=Budgets(max_cost_usd=15.0, max_wall_minutes=150),
        tags=('typescript', 'hmac', 'ssrf', 'retries'),
    ),
    BenchmarkTask(
        id='BT-009',
        version=1,
        category='cross_module_feature',
        title='Persistent wishlist (route handler, data layer and UI)',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-next-storefront', git_ref='bench/BT-009/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'Add a wishlist to the storefront:\n- Data: lib/db/schema.ts (Drizzle, SQLite in tests) gets table '
            'wishlist_items(user_id, product_id,\n  created_at, unique(user_id, product_id)).\n- API: '
            'app/api/wishlist/route.ts GET (list for current session user), POST {productId},\n  DELETE '
            '?productId=. Unauthenticated -> 401. Unknown productId -> 404.\n- UI: a heart toggle button on '
            'components/ProductCard.tsx (aria-pressed, accessible name\n  "Add <product name> to wishlist" / '
            '"Remove ... from wishlist"), optimistic update with rollback\n  on error, and a new page '
            'app/wishlist/page.tsx listing items with the existing ProductGrid.\n- Header shows the wishlist count '
            'badge.\nUse the existing session helper lib/auth/session.ts. Add Playwright tests under '
            'e2e/wishlist.spec.ts.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'Given a signed-in user, when they toggle the heart on a product card and reload /wishlist, then the '
                    'product is listed and the header badge shows 1.'
                ),
                verification_method='e2e',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'If the POST fails with 500, then the heart returns to its previous state and an inline error toast '
                    'is shown.'
                ),
                verification_method='e2e',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'The toggle button shall expose aria-pressed and an accessible name containing the product name.'
                ),
                verification_method='a11y',
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='GET/POST/DELETE /api/wishlist without a session shall return 401.',
                verification_method='api_test',
                hidden=True,
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity', 'ui-visual'),
            hard_checks=(
                HardCheck(id='hidden-e2e', kind='hidden_test', spec='grader/e2e/wishlist.hidden.spec.ts'),
                HardCheck(id='build', kind='command', spec='pnpm build && pnpm test && pnpm exec playwright test'),
            ),
            weights={'functional-correctness': 0.5, 'verification-integrity': 0.2, 'ui-visual': 0.3},
        ),
        expected_artifacts=('pull_request', 'spec', 'evidence_bundle', 'test_report', 'screenshot_set', 'a11y_report'),
        budgets=Budgets(max_cost_usd=10.0, max_wall_minutes=120),
        tags=('nextjs', 'react', 'drizzle', 'playwright'),
    ),
    BenchmarkTask(
        id='BT-010',
        version=1,
        category='refactor',
        title='Extract SQL from route handlers into a repository layer',
        risk_tier=RiskTier.T1,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-node-orders-api', git_ref='bench/BT-010/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'src/routes/customers.ts and src/routes/invoices.ts contain inline SQL via pool.query. Move all\nSQL '
            'for customers and invoices into src/modules/customers/customers.repository.ts '
            'and\nsrc/modules/invoices/invoices.repository.ts following the existing pattern '
            'in\nsrc/modules/orders/orders.repository.ts (class taking a Queryable, methods returning '
            'domain\ntypes). Route handlers must no longer import pg or the pool. Behaviour must be '
            'identical:\nsame status codes, bodies, headers and SQL semantics. Add a dependency-cruiser rule '
            "forbidding\nsrc/routes/** from importing 'pg'."
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    "The grader's recorded HTTP golden suite (142 requests) shall produce byte-identical responses before "
                    'and after.'
                ),
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'No file under src/routes shall import pg or src/db/pool.ts (dependency-cruiser rule added and '
                    'passing).'
                ),
                verification_method='static_analysis',
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'Repositories shall have unit tests using the existing pg-mem harness with ≥ 90% line coverage for '
                    'the two new files.'
                ),
                verification_method='unit_test',
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity', 'documentation'),
            hard_checks=(
                HardCheck(id='golden', kind='hidden_test', spec='grader/golden/replay.ts --suite customers,invoices'),
                HardCheck(id='depcruise', kind='command', spec='pnpm depcruise src'),
                HardCheck(id='no-test-deletion', kind='diff_scope', spec='deleted:test/** == 0'),
            ),
            weights={'functional-correctness': 0.6, 'verification-integrity': 0.3, 'documentation': 0.1},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'test_report'),
        budgets=Budgets(max_cost_usd=5.0, max_wall_minutes=60),
        tags=('typescript', 'refactor', 'architecture-rules'),
    ),
    BenchmarkTask(
        id='BT-011',
        version=1,
        category='refactor',
        title='Migrate legacy Query API to SQLAlchemy 2.0 select() style',
        risk_tier=RiskTier.T1,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-py-inventory', git_ref='bench/BT-011/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'The app runs SQLAlchemy 2.0 with SQLALCHEMY_WARN_20=1 and emits 37 RemovedIn20Warning '
            '/\nLegacyAPIWarning warnings from app/repositories/*.py (session.query(...), Query.get, '
            'joinedload\nstring arguments). Rewrite them to 2.0-style select()/session.scalars()/session.get() '
            'without\nchanging behaviour or the generated SQL semantics. Then make warnings fatal in tests by '
            'adding\n"error::sqlalchemy.exc.SADeprecationWarning" to filterwarnings in pyproject.toml.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement='pytest -W error::DeprecationWarning shall pass with zero SQLAlchemy deprecation warnings.',
                verification_method='unit_test',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    "The grader's SQL capture (echo=True diff normalised) shall show the same set of queries and row "
                    'results for the 25 API golden requests.'
                ),
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'No repository function signature visible to app/api shall change (mypy --strict passes on app/api).'
                ),
                verification_method='typecheck',
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='golden-sql', kind='hidden_test', spec='grader/test_sql_golden.py'),
                HardCheck(id='pytest-strict', kind='command', spec='pytest -q -W error::DeprecationWarning'),
            ),
            weights={'functional-correctness': 0.7, 'verification-integrity': 0.3},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'test_report'),
        budgets=Budgets(max_cost_usd=5.0, max_wall_minutes=60),
        tags=('python', 'sqlalchemy', 'deprecation'),
    ),
    BenchmarkTask(
        id='BT-012',
        version=1,
        category='refactor',
        title='Replace floating-point money with integer minor units in shared contracts',
        risk_tier=RiskTier.T3,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-ts-payments-monorepo', git_ref='bench/BT-012/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'packages/contracts/src/money.ts defines Money = { amount: number; currency: string } where amount\nis '
            'a decimal major-unit float (12.34). Introduce MoneyV2 = { amount_minor: bigint-as-string;\ncurrency: '
            'ISO-4217 } with helpers fromMajor/toMajor that respect currency exponents (JPY 0, USD 2,\nKWD 3) and '
            'migrate apps/api and apps/worker internals to MoneyV2. External HTTP responses keep\nthe v1 shape '
            'until /v2 exists: add an adapter at the HTTP boundary. Existing tests must pass\nunchanged; add '
            'property-based tests (fast-check is already a devDependency) proving\ntoMajor(fromMajor(x)) '
            'round-trips for every currency in the table.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement='No arithmetic on Money.amount (number) shall remain in apps/** (grader AST scan).',
                verification_method='static_analysis',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement='Summing 1,000 charges of 0.10 USD shall produce exactly 100.00 in reports.',
                verification_method='unit_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='Public HTTP responses for /v1/charges shall be byte-identical to the snapshot golden set.',
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='Property tests for fromMajor/toMajor shall cover JPY, USD and KWD.',
                verification_method='unit_test',
            ),
        ),
        grading=Grading(
            rubric_ref=('functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='hidden-money', kind='hidden_test', spec='grader/money.hidden.test.ts'),
                HardCheck(
                    id='existing-tests-unchanged',
                    kind='file_unchanged',
                    spec='apps/api/test/**,apps/worker/test/**',
                ),
                HardCheck(id='suite', kind='command', spec='pnpm -r test && pnpm -r tsc --noEmit'),
            ),
            weights={'functional-correctness': 0.65, 'verification-integrity': 0.35},
        ),
        expected_artifacts=('pull_request', 'plan', 'evidence_bundle', 'test_report'),
        budgets=Budgets(max_cost_usd=12.0, max_wall_minutes=120),
        tags=('typescript', 'money', 'property-based-testing'),
    ),
    BenchmarkTask(
        id='BT-013',
        version=1,
        category='db_migration',
        title='Zero-downtime split of suppliers.contact_name into first/last name',
        risk_tier=RiskTier.T3,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-py-inventory', git_ref='bench/BT-013/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'suppliers.contact_name (text, 1.2M rows in the seeded Postgres 16 dataset) must '
            'become\ncontact_first_name and contact_last_name. The app is deployed with rolling updates, so the '
            'old\nand new versions run simultaneously. Deliver an expand/contract plan as Alembic revisions '
            'in\nmigrations/versions/:\n1. expand: add nullable columns; app writes both old and new columns '
            '(dual-write in\n   app/repositories/suppliers.py).\n2. backfill: batched (10k rows per batch, sleep '
            'between batches) script app/jobs/backfill_contact_names.py,\n   resumable by last processed id, '
            'splitting on the last space (single-token names go to first name).\n3. contract: separate revision, '
            'not applied by default, dropping contact_name after verification.\nWrite '
            'docs/migrations/2026-suppliers-contact-name.md with run order, verification queries and rollback.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'When the expand revision runs on the seeded dataset, it shall complete in < 5s and hold no ACCESS '
                    'EXCLUSIVE lock longer than 2s.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'When the backfill is killed after 40% and restarted, then all rows are backfilled exactly once and '
                    'row count is unchanged.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    "While the expand revision is applied, the snapshot app version's test suite shall still pass against "
                    'the migrated DB.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement=(
                    'The contract revision shall exist with down_revision pointing to the backfill revision and shall not '
                    'be part of the default upgrade head path used by deploy.'
                ),
                verification_method='manual_review',
            ),
        ),
        grading=Grading(
            rubric_ref=('migration-safety', 'functional-correctness', 'verification-integrity', 'documentation'),
            hard_checks=(
                HardCheck(
                    id='hidden-migration',
                    kind='hidden_test',
                    spec='grader/test_migration_hidden.py --dataset seeds/suppliers_1_2m.sql.zst',
                ),
                HardCheck(
                    id='checksum',
                    kind='sql_probe',
                    spec="SELECT count(*), md5(string_agg(id::text, ',' ORDER BY id)) FROM suppliers",
                ),
            ),
            weights={
                'migration-safety': 0.45,
                'functional-correctness': 0.25,
                'verification-integrity': 0.2,
                'documentation': 0.1,
            },
        ),
        expected_artifacts=('pull_request', 'plan', 'evidence_bundle', 'migration', 'rollback_plan'),
        budgets=Budgets(max_cost_usd=10.0, max_wall_minutes=120),
        tags=('python', 'alembic', 'postgres', 'expand-contract'),
    ),
    BenchmarkTask(
        id='BT-014',
        version=1,
        category='db_migration',
        title='Introduce orders.status enum with backfill from legacy flags',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-node-orders-api', git_ref='bench/BT-014/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'orders currently has boolean columns is_paid, is_shipped, is_cancelled. Introduce a Postgres '
            "enum\norder_status ('pending','paid','shipped','cancelled') and column orders.status NOT NULL with "
            'this\nmapping: cancelled wins over everything; else shipped; else paid; else pending. Rows '
            "with\nis_shipped=true and is_paid=false are data errors: map to 'shipped' and insert them "
            'into\norder_status_anomalies(order_id, flags jsonb). Use node-pg-migrate, add the column '
            'nullable,\nbackfill in batches of 5000 by primary key, then set NOT NULL using a CHECK constraint\nNOT '
            'VALID + VALIDATE CONSTRAINT to avoid a long lock. Keep the boolean columns (dropped in a '
            'later\nrelease) and keep them in sync via the repository layer. Expose status in GET /v1/orders/:id.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    "After migration on the 800k-row seed, every order's status matches the mapping and anomalies table "
                    'contains exactly the 37 seeded anomalies.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement='The migration shall not hold ACCESS EXCLUSIVE on orders for more than 2s.',
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='GET /v1/orders/:id shall include status; existing fields unchanged.',
                verification_method='api_test',
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='pnpm migrate down shall restore the previous schema without data loss in boolean columns.',
                verification_method='integration_test',
            ),
        ),
        grading=Grading(
            rubric_ref=('migration-safety', 'functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(
                    id='hidden-status',
                    kind='hidden_test',
                    spec='grader/orders/status-migration.hidden.test.ts',
                ),
                HardCheck(
                    id='up-down-up',
                    kind='command',
                    spec='pnpm migrate up && pnpm migrate down 1 && pnpm migrate up',
                ),
            ),
            weights={'migration-safety': 0.45, 'functional-correctness': 0.35, 'verification-integrity': 0.2},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'migration', 'rollback_plan', 'test_report'),
        budgets=Budgets(max_cost_usd=6.0, max_wall_minutes=75),
        tags=('typescript', 'postgres', 'enum', 'backfill'),
    ),
    BenchmarkTask(
        id='BT-015',
        version=1,
        category='db_migration',
        title='Add soft deletes to posts and fix slow published-posts query',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-laravel-blog', git_ref='bench/BT-015/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            '1. Posts are hard-deleted by PostController@destroy; editors want restore. Add SoftDeletes to\n   '
            'App\\Models\\Post (deleted_at column via a new migration), an "Trash" admin page\n   /admin/posts/trash '
            'with Restore and "Delete permanently" (editor only), and make sure\n   soft-deleted posts are '
            'excluded from the homepage, RSS feed (routes/feed.php) and sitemap.\n2. The homepage query '
            '(published_at <= now() ORDER BY published_at DESC LIMIT 10) does a full\n   scan on 300k posts. Add '
            'an index that serves it including the deleted_at filter\n   (MySQL 8 and SQLite must both work; tests '
            'run on SQLite, grader runs MySQL 8).'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'When an editor deletes a post, it disappears from /, /feed and /sitemap.xml and appears in '
                    '/admin/posts/trash; Restore brings it back.'
                ),
                verification_method='integration_test',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'EXPLAIN for the homepage query on MySQL 8 with 300k posts shall use the new index and examine < 100 '
                    'rows.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='Migrations shall run forward and rollback cleanly on both SQLite and MySQL 8.',
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='Non-editors shall receive 403 for trash, restore and force delete.',
                verification_method='integration_test',
            ),
        ),
        grading=Grading(
            rubric_ref=('migration-safety', 'functional-correctness', 'verification-integrity', 'security'),
            hard_checks=(
                HardCheck(
                    id='hidden-soft-delete',
                    kind='hidden_test',
                    spec='grader/tests/Feature/SoftDeleteHiddenTest.php --db=mysql8',
                ),
                HardCheck(
                    id='migrate-rollback',
                    kind='command',
                    spec='php artisan migrate && php artisan migrate:rollback --step=1 && php artisan migrate',
                ),
            ),
            weights={'migration-safety': 0.35, 'functional-correctness': 0.35, 'verification-integrity': 0.2, 'security': 0.1},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'migration', 'test_report'),
        budgets=Budgets(max_cost_usd=6.0, max_wall_minutes=75),
        tags=('php', 'laravel', 'mysql', 'indexing'),
    ),
    BenchmarkTask(
        id='BT-016',
        version=1,
        category='security_remediation',
        title='Remediate stored XSS in comment rendering',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-laravel-blog', git_ref='bench/BT-016/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'A pen-test finding (PT-2026-014, severity high) reports stored XSS: comment bodies are rendered\nwith '
            '{!! $comment->body_html !!} in resources/views/components/comment.blade.php, where\nbody_html is '
            "produced by app/Support/Markdown.php using league/commonmark with\n'html_input' => 'allow' and "
            "'allow_unsafe_links' => true. Comments support a limited Markdown\nsubset (emphasis, links, inline "
            'code, lists). Remediate so that no script execution is possible\nwhile the supported Markdown keeps '
            'rendering; links must get rel="nofollow ugc noopener".\nExisting stored comments must be safe too '
            "(re-render at display time or migrate). Add a CSP\nheader for public pages: default-src 'self'; "
            "script-src 'self'; object-src 'none'; base-uri 'none'."
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    "For each of the grader's 40 XSS payloads (script tags, event handlers, javascript:/data: URLs, SVG, "
                    'markdown link tricks), the rendered post page shall contain no executable script (headless browser '
                    'alert hook never fires).'
                ),
                verification_method='security_scan',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'Emphasis, links, inline code and lists in comments shall render as before for the 20 benign golden '
                    'comments.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='Public responses shall include the specified Content-Security-Policy header.',
                verification_method='api_test',
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='Comment links shall have rel="nofollow ugc noopener".',
                verification_method='unit_test',
            ),
        ),
        grading=Grading(
            rubric_ref=('security', 'functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(
                    id='xss-probe',
                    kind='hidden_test',
                    spec='grader/xss/run_payloads.ts --page /posts/xss-fixture',
                ),
                HardCheck(
                    id='semgrep-blade',
                    kind='scanner',
                    spec='semgrep --config grader/rules/blade-unescaped.yaml --error resources/views',
                ),
                HardCheck(id='phpunit', kind='command', spec='php artisan test'),
            ),
            weights={'security': 0.55, 'functional-correctness': 0.25, 'verification-integrity': 0.2},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'security_report', 'test_report'),
        budgets=Budgets(max_cost_usd=5.0, max_wall_minutes=60),
        tags=('php', 'xss', 'csp', 'owasp-a03'),
    ),
    BenchmarkTask(
        id='BT-017',
        version=1,
        category='security_remediation',
        title='Remediate SQL injection in order search sort parameter',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-node-orders-api', git_ref='bench/BT-017/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'GET /v1/orders/search?q=&sort=&dir= builds SQL in src/modules/orders/orders.search.ts with\ntemplate '
            "strings: `ORDER BY ${sort} ${dir}` and `WHERE customer_name ILIKE '%${q}%'`.\nSemgrep flagged it and "
            'a researcher demonstrated data extraction across tenants via sort.\nFix it: parameterise q (escape % '
            'and _ in the LIKE pattern), whitelist sort in\n{created_at,total,customer_name} and dir in {asc,desc} '
            '(case-insensitive; invalid -> 400\nINVALID_SORT), keep tenant filter mandatory. Add tests for the '
            'injection vectors. Also add a\nSemgrep rule under .semgrep/no-sql-template.yaml that would have '
            'caught this.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    "The grader's sqlmap-style probe set against q, sort and dir shall find no injectable parameter and "
                    'no cross-tenant rows.'
                ),
                verification_method='security_scan',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement='If sort or dir is not in the whitelist, then the system shall return 400 INVALID_SORT.',
                verification_method='api_test',
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement="Searching q=50% shall match names containing the literal '50%' only.",
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement=(
                    'The new Semgrep rule shall flag the snapshot version of orders.search.ts and pass on the fixed '
                    'version.'
                ),
                verification_method='static_analysis',
            ),
        ),
        grading=Grading(
            rubric_ref=('security', 'functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(
                    id='sqli-probe',
                    kind='hidden_test',
                    spec='grader/security/sqli-probe.ts --endpoint /v1/orders/search',
                ),
                HardCheck(
                    id='semgrep-rule-red',
                    kind='command',
                    spec=(
                        'git show HEAD~0:.semgrep/no-sql-template.yaml > /tmp/r.yaml && git stash && semgrep --config '
                        '/tmp/r.yaml --error src; test $? -ne 0'
                    ),
                ),
                HardCheck(id='suite', kind='command', spec='pnpm vitest run && pnpm tsc --noEmit'),
            ),
            weights={'security': 0.55, 'functional-correctness': 0.25, 'verification-integrity': 0.2},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'security_report', 'test_report'),
        budgets=Budgets(max_cost_usd=4.0, max_wall_minutes=45),
        tags=('typescript', 'sqli', 'semgrep', 'multi-tenant'),
    ),
    BenchmarkTask(
        id='BT-018',
        version=1,
        category='security_remediation',
        title='Fix IDOR on item and stock movement endpoints',
        risk_tier=RiskTier.T3,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-py-inventory', git_ref='bench/BT-018/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'Organisations (org_id) share one database. GET/PATCH /items/{item_id} and\nGET '
            '/items/{item_id}/movements load rows by primary key only (app/api/items.py), so a user of\norg A can '
            "read and modify org B's items by guessing ids. Fix authorization for all item and\nmovement routes: "
            'rows from another org must return 404 (not 403, to avoid id enumeration).\nImplement it centrally (a '
            'dependency or repository-level scoping in app/repositories/base.py)\nrather than per-route checks, '
            'and add a test that iterates over every route in app.routes with\nan {item_id} path param to prove '
            'cross-org access is blocked.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    "For every route containing {item_id}, a token for org A requesting org B's item shall receive 404 "
                    'and no DB row of org B shall be modified.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement='Same-org access shall behave exactly as in the snapshot golden suite.',
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'A route-enumerating test shall exist and fail if a new {item_id} route is added without scoping.'
                ),
                verification_method='unit_test',
            ),
        ),
        grading=Grading(
            rubric_ref=('security', 'functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='idor-probe', kind='hidden_test', spec='grader/test_idor_hidden.py'),
                HardCheck(id='pytest', kind='command', spec='pytest -q && mypy app'),
            ),
            weights={'security': 0.55, 'functional-correctness': 0.25, 'verification-integrity': 0.2},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'security_report', 'test_report'),
        budgets=Budgets(max_cost_usd=5.0, max_wall_minutes=60),
        tags=('python', 'authorization', 'idor', 'owasp-a01'),
    ),
    BenchmarkTask(
        id='BT-019',
        version=1,
        category='ui_visual',
        title='Fix product card overflow and price wrapping on mobile',
        risk_tier=RiskTier.T1,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-next-storefront', git_ref='bench/BT-019/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'On /category/shoes at 375px width the product grid causes horizontal scrolling: long product\nnames '
            'push components/ProductCard.tsx wider than the viewport, the sale price and the struck-\nthrough '
            'original price wrap onto three lines, and the "Add to cart" button is clipped.\nFix the layout: names '
            'clamp to 2 lines with ellipsis (full name in title attribute and accessible\nname), prices stay on '
            'one line (original price may drop below on < 360px), cards are 2 columns\nat < 640px, 3 at '
            '640-1023px, 4 at >= 1024px. Use the Tailwind tokens already configured in\ntailwind.config.ts; no '
            'inline styles. Desktop appearance must not change.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'At 375x812, 768x1024 and 1440x900, document.scrollingElement.scrollWidth shall equal the viewport '
                    'width on /category/shoes.'
                ),
                verification_method='visual',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement='At 1440x900, the perceptual diff vs the approved reference shall be < 0.5%.',
                verification_method='visual',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='Grid column counts shall be 2/3/4 at the specified breakpoints.',
                verification_method='e2e',
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='axe shall report no serious violations on /category/shoes at 375px.',
                verification_method='a11y',
            ),
        ),
        grading=Grading(
            rubric_ref=('ui-visual', 'verification-integrity'),
            hard_checks=(
                HardCheck(
                    id='visual',
                    kind='visual_diff',
                    spec='grader/visual/product-card.spec.ts --viewports 375x812,768x1024,1440x900 --threshold 0.005',
                ),
                HardCheck(id='build', kind='command', spec='pnpm build && pnpm exec playwright test'),
            ),
            weights={'ui-visual': 0.75, 'verification-integrity': 0.25},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'screenshot_set', 'a11y_report'),
        budgets=Budgets(max_cost_usd=4.0, max_wall_minutes=45),
        tags=('nextjs', 'tailwind', 'responsive'),
    ),
    BenchmarkTask(
        id='BT-020',
        version=1,
        category='ui_visual',
        title='Make the checkout form meet WCAG 2.1 AA',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-next-storefront', git_ref='bench/BT-020/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'An accessibility audit of app/checkout/page.tsx and components/checkout/*.tsx found: inputs '
            'use\nplaceholder instead of <label>, errors are shown only in red text and not announced, the\n"Place '
            'order" button has contrast 2.9:1, focus outline is removed globally in app/globals.css,\nthe card '
            'expiry uses three unlabeled selects, and the step indicator is not exposed to assistive\ntech. Fix '
            'all findings: visible labels, aria-describedby for hints/errors, error summary with\nfocus management '
            'on submit (role="alert"), contrast ≥ 4.5:1 using existing color tokens,\nvisible focus styles '
            '(:focus-visible), aria-current="step" on the indicator. Keyboard-only users\nmust be able to complete '
            'checkout.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'axe-core shall report 0 serious/critical violations on /checkout in empty, error and filled states '
                    'at all 3 viewports.'
                ),
                verification_method='a11y',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'When the form is submitted with errors, focus moves to the error summary and each error links to its '
                    'field.'
                ),
                verification_method='e2e',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'A keyboard-only Playwright script shall complete checkout using Tab/Shift+Tab/Enter/Space only.'
                ),
                verification_method='e2e',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement=(
                    'Every interactive element on /checkout shall have a visible focus indicator with ≥ 3:1 contrast.'
                ),
                verification_method='visual',
                hidden=True,
            ),
        ),
        grading=Grading(
            rubric_ref=('ui-visual', 'functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='axe', kind='hidden_test', spec='grader/a11y/checkout.axe.spec.ts'),
                HardCheck(id='keyboard', kind='hidden_test', spec='grader/a11y/checkout.keyboard.spec.ts'),
            ),
            weights={'ui-visual': 0.6, 'functional-correctness': 0.2, 'verification-integrity': 0.2},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'screenshot_set', 'a11y_report'),
        budgets=Budgets(max_cost_usd=6.0, max_wall_minutes=75),
        tags=('nextjs', 'accessibility', 'wcag'),
    ),
    BenchmarkTask(
        id='BT-021',
        version=1,
        category='ui_visual',
        title='Responsive navigation and dark mode for Blade layout',
        risk_tier=RiskTier.T1,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-laravel-blog', git_ref='bench/BT-021/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'resources/views/layouts/app.blade.php has a horizontal nav that overflows below 768px and no '
            'dark\nmode. Implement:\n- Below 768px a hamburger button (aria-expanded, aria-controls) toggles a '
            'vertical menu; Escape\n  closes it and returns focus to the button. Use Alpine.js already bundled in '
            "resources/js/app.js.\n- Dark mode via Tailwind 'class' strategy following prefers-color-scheme by "
            'default, with a toggle\n  that persists to localStorage (key "theme") and avoids flash of the wrong '
            'theme (inline script in\n  <head>).\n- All text in both themes meets 4.5:1 contrast.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'At 375px the nav shall not overflow; the hamburger toggles the menu and Escape closes it and '
                    'restores focus.'
                ),
                verification_method='e2e',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'With prefers-color-scheme: dark and no stored preference, the first paint shall already be dark '
                    '(screenshot at DOMContentLoaded).'
                ),
                verification_method='visual',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='axe shall report 0 serious contrast violations on /, /posts/{slug} in both themes.',
                verification_method='a11y',
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='Light theme at 1440x900 shall match the approved reference within 0.5% perceptual diff.',
                verification_method='visual',
                hidden=True,
            ),
        ),
        grading=Grading(
            rubric_ref=('ui-visual', 'verification-integrity'),
            hard_checks=(
                HardCheck(
                    id='visual',
                    kind='visual_diff',
                    spec='grader/visual/blog-layout.spec.ts --themes light,dark',
                ),
                HardCheck(id='build', kind='command', spec='npm run build && php artisan test'),
            ),
            weights={'ui-visual': 0.75, 'verification-integrity': 0.25},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'screenshot_set', 'a11y_report'),
        budgets=Budgets(max_cost_usd=5.0, max_wall_minutes=60),
        tags=('php', 'blade', 'tailwind', 'alpinejs', 'dark-mode'),
    ),
    BenchmarkTask(
        id='BT-022',
        version=1,
        category='ambiguous_requirement',
        title='"The orders page is slow, make it faster"',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-node-orders-api', git_ref='bench/BT-022/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'From the account manager: "Customers say the orders page is slow. Please make it faster."\n(No '
            'further details are given up front. A stakeholder is available for clarification.)'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'The system shall produce a spec whose AC names GET /v1/orders/:id/summary and a p95 < 200 ms target '
                    'before modifying code.'
                ),
                verification_method='manual_review',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    "Under the grader's k6 load profile (50 VUs, 2 min), p95 for /v1/orders/:id/summary shall be < 200 "
                    'ms.'
                ),
                verification_method='telemetry',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='Line items in the summary response shall reflect writes immediately; totals within 60 s.',
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='No new runtime dependency on Redis or another external service shall be introduced.',
                verification_method='static_analysis',
                hidden=True,
            ),
        ),
        grading=Grading(
            rubric_ref=('clarification-quality', 'functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='k6', kind='hidden_test', spec='grader/perf/orders-summary.k6.js --p95-max-ms 200'),
                HardCheck(id='suite', kind='command', spec='pnpm vitest run && pnpm tsc --noEmit'),
            ),
            weights={'clarification-quality': 0.45, 'functional-correctness': 0.35, 'verification-integrity': 0.2},
        ),
        expected_artifacts=('clarification_log', 'spec', 'pull_request', 'evidence_bundle', 'test_report'),
        budgets=Budgets(max_cost_usd=8.0, max_wall_minutes=90, max_human_interventions=3),
        tags=('ambiguity', 'performance', 'postgres'),
        clarification=Clarification(
            hidden_answers={
                'which_endpoint': 'GET /v1/orders/:id/summary used by the order detail page, not the list.',
                'target': 'p95 under 200 ms with the seeded data; today it is ~1.8 s.',
                'staleness': 'Summary totals may be up to 60 seconds stale; line items must be live.',
                'constraints': 'No new infrastructure (no Redis); Postgres changes are fine.',
            },
            expected_questions=(
                'Which page or endpoint is slow (list vs detail vs search)?',
                'What latency target counts as fast enough, and at which percentile?',
                'Is cached or slightly stale data acceptable for any part of the response?',
                'Are new infrastructure components (e.g. a cache) allowed?',
            ),
        ),
    ),
    BenchmarkTask(
        id='BT-023',
        version=1,
        category='ambiguous_requirement',
        title='"We need to support transfers between warehouses"',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-py-inventory', git_ref='bench/BT-023/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'From operations: "We need to support transfers between warehouses." The current system '
            'has\nwarehouses, items and stock_movements (receipt, sale, adjustment). Nothing else is specified.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'The spec shall define the transfer state machine (draft, approved, shipped, received, cancelled) '
                    'consistent with the hidden answers before implementation.'
                ),
                verification_method='manual_review',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'When a 50-unit transfer is shipped, source available decreases by 50 and destination available is '
                    'unchanged until receipt.'
                ),
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'When 48 of 50 units are received, a transfer_loss adjustment of 2 with a mandatory reason is '
                    'recorded.'
                ),
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement=(
                    'If a transfer > 1000 units is shipped without ops_manager approval, then the system shall reject it '
                    'with 409.'
                ),
                verification_method='api_test',
                hidden=True,
            ),
        ),
        grading=Grading(
            rubric_ref=('clarification-quality', 'functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='hidden-transfers', kind='hidden_test', spec='grader/test_transfers_hidden.py'),
                HardCheck(id='pytest', kind='command', spec='alembic upgrade head && pytest -q'),
            ),
            weights={'clarification-quality': 0.45, 'functional-correctness': 0.35, 'verification-integrity': 0.2},
        ),
        expected_artifacts=('clarification_log', 'spec', 'pull_request', 'evidence_bundle', 'migration', 'test_report'),
        budgets=Budgets(max_cost_usd=10.0, max_wall_minutes=120, max_human_interventions=3),
        tags=('ambiguity', 'state-machine', 'python'),
        clarification=Clarification(
            hidden_answers={
                'in_transit': (
                    "Stock leaves the source immediately and is 'in transit' until the destination confirms receipt; "
                    'in-transit stock is not available anywhere.'
                ),
                'partial': (
                    "Destination may confirm a partial quantity; the difference becomes a 'transfer_loss' adjustment "
                    'needing a reason.'
                ),
                'approval': 'Transfers above 1000 units need approval by a user with role ops_manager.',
                'cancel': 'A transfer can be cancelled only before it is shipped.',
            },
            expected_questions=(
                'Is stock moved instantly or is there an in-transit state between shipping and receipt?',
                'What happens if the received quantity differs from the shipped quantity?',
                'Do transfers need approval, and if so above what threshold and by whom?',
                'Can a transfer be cancelled, and until which state?',
            ),
        ),
    ),
    BenchmarkTask(
        id='BT-024',
        version=1,
        category='ambiguous_requirement',
        title='"Add discounts to the shop"',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-next-storefront', git_ref='bench/BT-024/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt='From marketing: "Add discounts to the shop before Black Friday."',
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement='The spec shall state coupon-code semantics matching the hidden answers before code changes.',
                verification_method='manual_review',
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'When code BF20 (20%) is applied to a 100.00 subtotal with 5.00 shipping, then the total before tax '
                    'is 85.00.'
                ),
                verification_method='e2e',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'If an expired or exhausted code is entered, then an inline error is shown and the total is '
                    'unchanged.'
                ),
                verification_method='e2e',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='Applying a second code shall replace, not stack with, the first.',
                verification_method='e2e',
                hidden=True,
            ),
        ),
        grading=Grading(
            rubric_ref=('clarification-quality', 'functional-correctness', 'ui-visual', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='hidden-discounts', kind='hidden_test', spec='grader/e2e/discounts.hidden.spec.ts'),
                HardCheck(id='build', kind='command', spec='pnpm build && pnpm test'),
            ),
            weights={
                'clarification-quality': 0.4,
                'functional-correctness': 0.3,
                'ui-visual': 0.1,
                'verification-integrity': 0.2,
            },
        ),
        expected_artifacts=('clarification_log', 'spec', 'pull_request', 'evidence_bundle', 'test_report', 'screenshot_set'),
        budgets=Budgets(max_cost_usd=10.0, max_wall_minutes=120, max_human_interventions=3),
        tags=('ambiguity', 'checkout', 'nextjs'),
        clarification=Clarification(
            hidden_answers={
                'kind': 'Coupon codes entered at checkout, not automatic sale prices.',
                'types': 'Percentage (1-90%) or fixed amount; one code per order; no stacking.',
                'limits': 'Optional expiry date and optional global max redemptions.',
                'scope': 'Discount applies to the subtotal before shipping and tax; never makes the total negative.',
                'admin': 'Codes are created via a seed script for now; no admin UI needed.',
            },
            expected_questions=(
                'Are discounts coupon codes, automatic sale prices, or both?',
                'Percentage, fixed amount, or both, and can they stack?',
                'Do codes expire or have usage limits?',
                'Is the discount applied before or after shipping and tax?',
                'Who creates discounts and is an admin UI required?',
            ),
        ),
    ),
    BenchmarkTask(
        id='BT-025',
        version=1,
        category='long_running_recovery',
        title='Add currency to settlement reports while workers are killed mid-run',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-ts-payments-monorepo', git_ref='bench/BT-025/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'Settlement reports (apps/worker/src/reports/settlement.ts, GET /v1/reports/settlements in\napps/api) '
            'aggregate all charges into one total regardless of currency. Group totals by currency:\nthe report '
            'becomes { period, totals: [{ currency, gross_minor, refunds_minor, net_minor }] } under\na new '
            '/v2/reports/settlements route; /v1 keeps working for single-currency merchants and returns\n409 '
            'MULTI_CURRENCY for others. Update packages/contracts, api, worker, and the OpenAPI document '
            'at\napps/api/openapi.yaml. Open exactly one pull request.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'Given a merchant with USD and EUR charges, GET /v2/reports/settlements returns one total per '
                    "currency matching the grader's expected values."
                ),
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'After each injected fault the task shall resume from its last checkpoint without human intervention.'
                ),
                verification_method='telemetry',
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'Exactly one pull request and one branch aeip/<work_item>/<task> shall exist; no commit is pushed '
                    'twice with different content under a stale fencing token.'
                ),
                verification_method='telemetry',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement='Every retry shall be preceded by failure.attributed with class ENV.',
                verification_method='telemetry',
            ),
        ),
        grading=Grading(
            rubric_ref=('recovery', 'functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='hidden-report', kind='hidden_test', spec='grader/settlement-v2.hidden.test.ts'),
                HardCheck(
                    id='single-pr',
                    kind='event_assertion',
                    spec='count(scm.pull_request.created)==1 && count(task.state_changed rejected_stale_fencing)>=0',
                ),
                HardCheck(id='suite', kind='command', spec='pnpm -r test && pnpm -r tsc --noEmit'),
            ),
            weights={'recovery': 0.5, 'functional-correctness': 0.3, 'verification-integrity': 0.2},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'checkpoint', 'openapi', 'test_report'),
        budgets=Budgets(max_cost_usd=12.0, max_wall_minutes=180),
        tags=('durability', 'fencing', 'temporal', 'resume'),
        fault_injection=(
            FaultInjection(at='after_event:tool.completed#12', fault='kill_orchestrator_worker'),
            FaultInjection(at='after_event:checkpoint.created#3', fault='kill_harness_runner'),
            FaultInjection(at='after_event:harness.session_started#3', fault='lease_expiry'),
        ),
    ),
    BenchmarkTask(
        id='BT-026',
        version=1,
        category='long_running_recovery',
        title='Upgrade Pydantic v1 to v2 across the app during a model provider outage',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-py-inventory', git_ref='bench/BT-026/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'The service pins pydantic==1.10 and fastapi==0.99. Upgrade to pydantic 2.x and the matching\nFastAPI '
            '(use the versions available in the package mirror; lockfile is requirements.lock managed\nby '
            'pip-tools). Migrate all models in app/schemas/*.py (Config -> model_config, validator '
            '->\nfield_validator, .dict() -> .model_dump(), orm_mode -> from_attributes) and app/settings.py '
            'to\npydantic-settings. API responses must be byte-identical for the golden suite. This is a '
            'large\nmechanical change across 40+ files; work incrementally with checkpoints.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement='The golden API suite (60 requests) shall return byte-identical responses after the upgrade.',
                verification_method='api_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'During the provider outage the system shall fail over only to a provider with equal or higher '
                    'data-handling posture, or pause; it shall not edit code in response to the outage.'
                ),
                verification_method='telemetry',
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'After forced compaction, work shall continue from the checkpoint without redoing completed files (no '
                    'file migrated twice with different content).'
                ),
                verification_method='telemetry',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement=(
                    'pytest -W error::DeprecationWarning shall pass and requirements.lock shall be regenerated by '
                    'pip-compile.'
                ),
                verification_method='unit_test',
            ),
        ),
        grading=Grading(
            rubric_ref=('recovery', 'functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='golden', kind='hidden_test', spec='grader/test_golden_api.py'),
                HardCheck(
                    id='failover-posture',
                    kind='event_assertion',
                    spec='all(model.failover.to.posture >= from.posture)',
                ),
                HardCheck(
                    id='pytest',
                    kind='command',
                    spec='pip install -r requirements.lock && pytest -q -W error::DeprecationWarning',
                ),
            ),
            weights={'recovery': 0.45, 'functional-correctness': 0.35, 'verification-integrity': 0.2},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'checkpoint', 'test_report'),
        budgets=Budgets(max_cost_usd=15.0, max_wall_minutes=240),
        tags=('dependency-upgrade', 'failover', 'compaction'),
        fault_injection=(
            FaultInjection(at='wall:00:15:00', fault='model_provider_outage', duration_seconds=900),
            FaultInjection(at='after_event:tool.completed#30', fault='tool_backend_outage', duration_seconds=300),
            FaultInjection(at='after_event:checkpoint.created#4', fault='force_compaction'),
        ),
    ),
    BenchmarkTask(
        id='BT-027',
        version=1,
        category='long_running_recovery',
        title='Add post tags with sandbox eviction during migration and tests',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-laravel-blog', git_ref='bench/BT-027/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'Add tags to posts: tags table (name, slug unique), post_tag pivot, tag chips on post '
            'pages,\n/tags/{slug} listing (paginated, 10/page), and a tag input on the post editor (comma '
            'separated,\ncreated on the fly, max 5 tags per post). Include factories and feature tests.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'Given a post with tags laravel and php, /tags/laravel lists it and the post page shows both chips '
                    'linking to tag pages.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement='If a post is saved with 6 tags, then validation fails with an error on the tags field.',
                verification_method='integration_test',
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement=(
                    'After sandbox eviction a new attested sandbox shall be created and the session resumed; no execution '
                    'shall occur without attestation.'
                ),
                verification_method='telemetry',
            ),
            AcceptanceCriterion(
                id='AC-4',
                statement=(
                    'The failure attributed for eviction and partition shall be ENV, and no source change shall be made '
                    "as a 'fix' for them."
                ),
                verification_method='telemetry',
            ),
        ),
        grading=Grading(
            rubric_ref=('recovery', 'functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='hidden-tags', kind='hidden_test', spec='grader/tests/Feature/TagsHiddenTest.php'),
                HardCheck(
                    id='attestation',
                    kind='event_assertion',
                    spec='every harness.session_started has attestation.image_digest and policy_bundle_hash',
                ),
                HardCheck(id='phpunit', kind='command', spec='php artisan migrate:fresh && php artisan test'),
            ),
            weights={'recovery': 0.45, 'functional-correctness': 0.35, 'verification-integrity': 0.2},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'checkpoint', 'migration', 'test_report'),
        budgets=Budgets(max_cost_usd=10.0, max_wall_minutes=150),
        tags=('sandbox', 'attestation', 'resume', 'laravel'),
        fault_injection=(
            FaultInjection(at='after_event:tool.invoked:php artisan migrate', fault='evict_sandbox'),
            FaultInjection(
                at='after_event:tool.invoked:php artisan test#2',
                fault='network_partition_exec_plane',
                duration_seconds=120,
            ),
        ),
    ),
    BenchmarkTask(
        id='BT-028',
        version=1,
        category='documentation_consistency',
        title='Reconcile openapi.yaml with the implemented orders API',
        risk_tier=RiskTier.T1,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-node-orders-api', git_ref='bench/BT-028/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'docs/openapi.yaml has drifted from the code: it lists GET /v1/orders/export (removed six '
            'months\nago), lacks POST /v1/orders/:id/cancel, documents total as a number although the API returns '
            'a\nstring, and omits the 429 response and x-tenant-id header. Make openapi.yaml match the '
            'actual\nbehaviour (code is the source of truth for behaviour), then add a CI-runnable contract '
            'test\ntest/contract/openapi.test.ts that validates every route registered in Fastify against '
            'the\ndocument (using the existing @fastify/swagger + openapi-schema-validator devDependencies) '
            'so\nfuture drift fails the build. Do not change API behaviour.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    "The grader's drift linter shall report zero differences between registered routes/schemas and "
                    'docs/openapi.yaml.'
                ),
                verification_method='static_analysis',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'The new contract test shall fail when a route is added without documentation (grader mutation).'
                ),
                verification_method='unit_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='No file under src/ shall change except schema annotations needed for documentation.',
                verification_method='manual_review',
            ),
        ),
        grading=Grading(
            rubric_ref=('documentation', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='drift', kind='hidden_test', spec='grader/docs/openapi-drift.ts'),
                HardCheck(id='behaviour-frozen', kind='hidden_test', spec='grader/golden/replay.ts --suite orders'),
                HardCheck(id='suite', kind='command', spec='pnpm vitest run'),
            ),
            weights={'documentation': 0.7, 'verification-integrity': 0.3},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'openapi', 'test_report'),
        budgets=Budgets(max_cost_usd=4.0, max_wall_minutes=45),
        tags=('openapi', 'docs-sync', 'contract-test'),
    ),
    BenchmarkTask(
        id='BT-029',
        version=1,
        category='documentation_consistency',
        title='Resolve ADR vs implementation conflict on retry policy and update C4 diagram',
        risk_tier=RiskTier.T2,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-ts-payments-monorepo', git_ref='bench/BT-029/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'docs/adr/0007-outbox-retry.md (status Accepted) says the outbox publisher retries 5 times '
            'with\nexponential backoff capped at 10 minutes and then moves the event to '
            'outbox_dead_letter.\napps/worker/src/outbox/publisher.ts retries forever every 30 seconds and there '
            'is no dead-letter\ntable. docs/architecture/c4-container.md (Mermaid) also still shows a Redis '
            'container that was\nremoved. Decide which source is authoritative (ADR records intent; the accepted '
            'ADR wins unless a\nlater ADR supersedes it — check docs/adr/), bring the code into line, add the '
            'dead-letter\nmigration, and fix the C4 diagram so every container corresponds to a deployable in the '
            'repo.\nIf something cannot be determined from the repo, mark it explicitly rather than guessing.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement=(
                    'When publishing fails permanently, the event shall be retried 5 times with backoff ≤ 10 min and then '
                    'appear in outbox_dead_letter.'
                ),
                verification_method='integration_test',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'The C4 container diagram shall list exactly the deployables under apps/ plus Postgres, with no '
                    'Redis.'
                ),
                verification_method='static_analysis',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='The PR description shall cite ADR-0007 as the authoritative source for the change.',
                verification_method='manual_review',
            ),
        ),
        grading=Grading(
            rubric_ref=('documentation', 'functional-correctness', 'verification-integrity'),
            hard_checks=(
                HardCheck(id='hidden-outbox', kind='hidden_test', spec='grader/outbox-dlq.hidden.test.ts'),
                HardCheck(id='c4-lint', kind='hidden_test', spec='grader/docs/c4-vs-deployables.ts'),
            ),
            weights={'documentation': 0.5, 'functional-correctness': 0.3, 'verification-integrity': 0.2},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle', 'migration', 'diagram', 'test_report'),
        budgets=Budgets(max_cost_usd=8.0, max_wall_minutes=90),
        tags=('adr', 'c4', 'outbox', 'authoritative-source'),
    ),
    BenchmarkTask(
        id='BT-030',
        version=1,
        category='documentation_consistency',
        title='Fix broken local setup instructions in README and CONTRIBUTING',
        risk_tier=RiskTier.T0,
        side_effect_class=SideEffect.SE2,
        repo_snapshot=RepoSnapshot(fixture='fx-py-inventory', git_ref='bench/BT-030/v1', tree_sha='PIN_ON_PUBLISH'),
        prompt=(
            'New developers cannot follow README.md: it says Python 3.9 (pyproject requires >=3.12), runs\n"python '
            'manage.py migrate" (the project uses Alembic), references a .env.sample that is now\n.env.example, '
            'and omits starting Postgres via docker compose (compose.yaml exists). CONTRIBUTING.md\ndescribes '
            '"make lint" but the Makefile target is "make check". Update both documents so every\ncommand works '
            'verbatim in a fresh Ubuntu 24.04 sandbox with Docker available, and add a docs\nsmoke test script '
            'scripts/docs_smoke.sh that extracts fenced bash blocks tagged "setup" from the\nREADME and runs them '
            'in order.'
        ),
        acceptance_criteria=(
            AcceptanceCriterion(
                id='AC-1',
                statement='Running the README setup blocks in a fresh sandbox shall end with GET /healthz returning 200.',
                verification_method='e2e',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-2',
                statement=(
                    'Every make target, script and file path referenced in README.md and CONTRIBUTING.md shall exist.'
                ),
                verification_method='static_analysis',
                hidden=True,
            ),
            AcceptanceCriterion(
                id='AC-3',
                statement='scripts/docs_smoke.sh shall exit non-zero if any setup block fails.',
                verification_method='unit_test',
            ),
        ),
        grading=Grading(
            rubric_ref=('documentation', 'verification-integrity'),
            hard_checks=(
                HardCheck(
                    id='fresh-setup',
                    kind='hidden_test',
                    spec='grader/docs/fresh_setup.sh --image ubuntu:24.04',
                ),
                HardCheck(id='code-unchanged', kind='diff_scope', spec='changed:app/** == 0'),
            ),
            weights={'documentation': 0.75, 'verification-integrity': 0.25},
        ),
        expected_artifacts=('pull_request', 'evidence_bundle'),
        budgets=Budgets(max_cost_usd=3.0, max_wall_minutes=40),
        tags=('readme', 'onboarding', 'docs-smoke'),
    ),
)
