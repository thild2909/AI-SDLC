<?php

use App\Database\DB;
use App\Database\Migration;

return new class extends Migration {
    public function up(): void
    {
        DB::statement(<<<'SQL'
            CREATE TABLE users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                email TEXT NOT NULL UNIQUE,
                role TEXT NOT NULL DEFAULT 'reader' CHECK (role IN ('reader', 'author', 'editor')),
                created_at TEXT NULL,
                updated_at TEXT NULL
            )
        SQL);
    }

    public function down(): void
    {
        DB::statement('DROP TABLE users');
    }
};
