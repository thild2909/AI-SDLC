<?php

use App\Database\DB;
use App\Database\Migration;

return new class extends Migration {
    public function up(): void
    {
        // pending | approved | rejected (validated by App\Models\Comment); comments that already exist were public
        DB::statement("ALTER TABLE comments ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'");
        DB::statement("UPDATE comments SET status = 'approved'");
        DB::statement('CREATE INDEX comments_status_created_at_index ON comments (status, created_at)');
        DB::statement('CREATE INDEX comments_author_email_status_index ON comments (author_email, status)');
    }

    public function down(): void
    {
        DB::statement('DROP INDEX comments_author_email_status_index');
        DB::statement('DROP INDEX comments_status_created_at_index');
        DB::statement('ALTER TABLE comments DROP COLUMN status');
    }
};
