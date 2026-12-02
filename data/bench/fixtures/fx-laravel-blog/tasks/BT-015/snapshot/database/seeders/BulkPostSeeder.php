<?php

namespace Database\Seeders;

use App\Database\DB;
use App\Database\Seeder;

/**
 * Production-like volume for query-plan work: `php artisan db:seed` does not run it; call
 * (new BulkPostSeeder($count))->run() from a test or tinker-style script. Inserts $count posts in one statement.
 */
final class BulkPostSeeder extends Seeder
{
    public function __construct(private readonly int $count = 300_000)
    {
    }

    public function run(): void
    {
        $userId = (int) (DB::scalar('SELECT min(id) FROM users') ?? 0);
        if ($userId === 0) {
            $userId = DB::insert("INSERT INTO users (name, email, role) VALUES ('Bulk Author', 'bulk@example.com', 'author')");
        }
        DB::statement(<<<'SQL'
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
            INSERT INTO posts (user_id, title, slug, body, published_at, created_at, updated_at)
            SELECT ?, 'Bulk post ' || i, 'bulk-post-' || i, 'Generated body ' || i,
                   CASE WHEN i % 20 = 0 THEN NULL ELSE datetime('2020-01-01', '+' || (i * 7) || ' minutes') END,
                   datetime('2020-01-01', '+' || (i * 7) || ' minutes'), datetime('2020-01-01', '+' || (i * 7) || ' minutes')
            FROM n
        SQL, [$this->count, $userId]);
    }
}
