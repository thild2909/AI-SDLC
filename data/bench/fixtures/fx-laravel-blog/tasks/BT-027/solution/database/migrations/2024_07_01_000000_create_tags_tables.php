<?php

use App\Database\DB;
use App\Database\Migration;

return new class extends Migration {
    public function up(): void
    {
        DB::statement(<<<'SQL'
            CREATE TABLE tags (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                slug TEXT NOT NULL,
                created_at TEXT NULL,
                updated_at TEXT NULL
            )
        SQL);
        DB::statement('CREATE UNIQUE INDEX tags_slug_unique ON tags (slug)');
        DB::statement(<<<'SQL'
            CREATE TABLE post_tag (
                post_id INTEGER NOT NULL REFERENCES posts (id) ON DELETE CASCADE,
                tag_id INTEGER NOT NULL REFERENCES tags (id) ON DELETE CASCADE,
                PRIMARY KEY (post_id, tag_id)
            )
        SQL);
        DB::statement('CREATE INDEX post_tag_tag_id_index ON post_tag (tag_id)');
    }

    public function down(): void
    {
        DB::statement('DROP TABLE post_tag');
        DB::statement('DROP TABLE tags');
    }
};
