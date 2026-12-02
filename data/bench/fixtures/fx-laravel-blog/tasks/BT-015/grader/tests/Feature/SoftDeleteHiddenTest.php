<?php

namespace Tests\Feature\Hidden;

use App\Database\DB;
use App\Database\Migrator;
use App\Database\Schema;
use App\Models\User;
use Database\Seeders\BulkPostSeeder;
use Tests\TestCase;

/** BT-015 hidden acceptance tests: soft deletes + trash admin (AC-1, AC-4), homepage index (AC-2), migrations (AC-3). */
final class SoftDeleteHiddenTest extends TestCase
{
    protected bool $seed = true;

    private function user(string $email): User
    {
        return User::query()->where('email', $email)->first();
    }

    private function secondPostId(): int
    {
        return (int) DB::scalar("SELECT id FROM posts WHERE slug = 'second-post'");
    }

    public function testAc1DeletedPostLeavesPublicPagesAndCanBeRestored(): void
    {
        $id = $this->secondPostId();
        $this->actingAs($this->user('editor@example.com'))->delete('/posts/second-post')->assertRedirect('/');
        $this->assertSame(1, (int) DB::scalar('SELECT count(*) FROM posts WHERE id = ? AND deleted_at IS NOT NULL', [$id]), 'the row must be kept with deleted_at set');

        $this->get('/')->assertOk()->assertDontSee('Second Post')->assertSee('Hello World');
        $this->assertStringNotContainsString('Second Post', $this->get('/feed')->assertOk()->content());
        $this->assertStringNotContainsString('second-post', $this->get('/sitemap.xml')->assertOk()->content());
        $this->get('/posts/second-post')->assertNotFound();

        $this->get('/admin/posts/trash')->assertOk()->assertSee('Second Post')->assertDontSee('Hello World');
        $this->post("/admin/posts/$id/restore")->assertRedirect();
        $this->assertSame(1, (int) DB::scalar('SELECT count(*) FROM posts WHERE id = ? AND deleted_at IS NULL', [$id]));
        $this->get('/')->assertSee('Second Post');
        $this->assertStringContainsString('Second Post', $this->get('/feed')->content());
        $this->assertStringContainsString('second-post', $this->get('/sitemap.xml')->content());
        $this->get('/admin/posts/trash')->assertOk()->assertDontSee('Second Post');
    }

    public function testDeletePermanentlyRemovesTheRow(): void
    {
        $id = (int) DB::scalar("SELECT id FROM posts WHERE slug = 'hello-world'");
        $this->actingAs($this->user('editor@example.com'))->delete('/posts/hello-world')->assertRedirect('/');
        $this->assertSame(2, (int) DB::scalar('SELECT count(*) FROM comments WHERE post_id = ?', [$id]), 'soft delete keeps comments');
        $this->delete("/admin/posts/$id")->assertRedirect();
        $this->assertSame(0, (int) DB::scalar('SELECT count(*) FROM posts WHERE id = ?', [$id]));
        $this->assertSame(0, (int) DB::scalar('SELECT count(*) FROM comments WHERE post_id = ?', [$id]));
    }

    public function testAc4NonEditorsGet403ForTrashRestoreAndForceDelete(): void
    {
        $id = $this->secondPostId();
        $this->actingAs($this->user('editor@example.com'))->delete('/posts/second-post')->assertRedirect('/');
        foreach (['author@example.com', 'reader@example.com', null] as $email) {
            $email === null ? $this->logout() : $this->actingAs($this->user($email));
            $this->get('/admin/posts/trash')->assertForbidden();
            $this->post("/admin/posts/$id/restore")->assertForbidden();
            $this->delete("/admin/posts/$id")->assertForbidden();
        }
        $this->assertSame(1, (int) DB::scalar('SELECT count(*) FROM posts WHERE id = ? AND deleted_at IS NOT NULL', [$id]));
    }

    public function testAc2HomepageQueryIsServedByAnIndex(): void
    {
        (new BulkPostSeeder(5000))->run();
        DB::statement("UPDATE posts SET deleted_at = '2026-02-01 00:00:00' WHERE id % 10 = 0");
        DB::statement('ANALYZE');

        DB::enableQueryLog();
        $this->get('/')->assertOk();
        DB::disableQueryLog();
        $query = null;
        foreach (DB::getQueryLog() as $q) {
            if (preg_match('/FROM\s+posts\b/i', $q['query']) && preg_match('/ORDER BY\s+published_at\s+DESC/i', $q['query'])) {
                $query = $q;
            }
        }
        $this->assertNotNull($query, 'homepage must query posts ORDER BY published_at DESC');
        $this->assertTrue((bool) preg_match('/deleted_at\s+IS\s+NULL/i', $query['query']), 'homepage query must exclude soft-deleted posts: ' . $query['query']);

        $plan = array_column(DB::select('EXPLAIN QUERY PLAN ' . $query['query'], $query['bindings']), 'detail');
        $text = implode(' | ', $plan);
        foreach ($plan as $line) {
            if (preg_match('/\b(SCAN|SEARCH)\s+posts\b/i', $line)) {
                $this->assertTrue((bool) preg_match('/USING (COVERING )?INDEX/i', $line), "homepage query must use an index, plan: $text");
                $this->assertFalse((bool) preg_match('/^SCAN posts USING (COVERING )?INDEX posts_slug_unique/i', $line), "slug index scan is a full scan, plan: $text");
            }
        }
        $this->assertFalse(str_contains($text, 'TEMP B-TREE'), "ORDER BY published_at must be served by the index (no temp b-tree), plan: $text");
        $this->assertTrue((bool) preg_match('/SEARCH posts/i', $text), "expected an index SEARCH (not a SCAN) over posts, plan: $text");
    }

    public function testAc3MigrationsRollBackAndReapplyCleanly(): void
    {
        $m = new Migrator();
        $m->reset();
        $this->assertSame(['migrations'], Schema::tables(), 'reset must drop every table');
        $m->run();
        $this->assertTrue(Schema::hasColumn('posts', 'deleted_at'));
        $hasIndex = false;
        foreach (Schema::indexes('posts') as $index) {
            $hasIndex = $hasIndex || in_array('published_at', Schema::indexColumns($index), true);
        }
        $this->assertTrue($hasIndex, 'an index on posts must include published_at');
        $m->rollback(1);
        $m->run();
        $this->assertTrue(Schema::hasColumn('posts', 'deleted_at'));
    }
}
