<?php

use App\Database\DB;
use App\Database\Migration;

return new class extends Migration {
    public function up(): void
    {
        DB::statement(<<<'SQL'
            CREATE TABLE posts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id INTEGER NOT NULL REFERENCES users (id),
                title TEXT NOT NULL,
                slug TEXT NOT NULL,
                body TEXT NOT NULL,
                published_at TEXT NULL,
                created_at TEXT NULL,
                updated_at TEXT NULL
            )
        SQL);
        DB::statement('CREATE UNIQUE INDEX posts_slug_unique ON posts (slug)');
    }

    public function down(): void
    {
        DB::statement('DROP TABLE posts');
    }
};
