<?php

use App\Database\DB;
use App\Database\Migration;

return new class extends Migration {
    public function up(): void
    {
        DB::statement('ALTER TABLE posts ADD COLUMN deleted_at TEXT NULL');
        // Serves the homepage query: WHERE deleted_at IS NULL AND published_at <= ? ORDER BY published_at DESC LIMIT 10
        DB::statement('CREATE INDEX posts_deleted_at_published_at_index ON posts (deleted_at, published_at)');
    }

    public function down(): void
    {
        DB::statement('DROP INDEX posts_deleted_at_published_at_index');
        DB::statement('ALTER TABLE posts DROP COLUMN deleted_at');
    }
};
