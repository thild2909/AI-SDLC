<?php

use App\Database\DB;
use App\Database\Migration;

return new class extends Migration {
    public function up(): void
    {
        DB::statement(<<<'SQL'
            CREATE TABLE comments (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                post_id INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
                author_name TEXT NOT NULL,
                author_email TEXT NOT NULL,
                body TEXT NOT NULL,
                created_at TEXT NULL,
                updated_at TEXT NULL
            )
        SQL);
        DB::statement('CREATE INDEX comments_post_id_index ON comments (post_id)');
    }

    public function down(): void
    {
        DB::statement('DROP TABLE comments');
    }
};
