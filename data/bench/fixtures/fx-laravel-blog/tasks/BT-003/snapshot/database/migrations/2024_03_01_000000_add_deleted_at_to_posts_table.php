<?php

use App\Database\DB;
use App\Database\Migration;

return new class extends Migration {
    public function up(): void
    {
        DB::statement('ALTER TABLE posts ADD COLUMN deleted_at TEXT NULL');
    }

    public function down(): void
    {
        DB::statement('ALTER TABLE posts DROP COLUMN deleted_at');
    }
};
