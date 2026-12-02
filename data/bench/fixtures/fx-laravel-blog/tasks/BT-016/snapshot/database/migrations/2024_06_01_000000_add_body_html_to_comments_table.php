<?php

use App\Database\DB;
use App\Database\Migration;
use App\Support\Markdown;

return new class extends Migration {
    public function up(): void
    {
        DB::statement('ALTER TABLE comments ADD COLUMN body_html TEXT NULL');
        foreach (DB::select('SELECT id, body FROM comments') as $row) {
            DB::affecting('UPDATE comments SET body_html = ? WHERE id = ?', [Markdown::toHtml($row['body']), $row['id']]);
        }
    }

    public function down(): void
    {
        DB::statement('ALTER TABLE comments DROP COLUMN body_html');
    }
};
