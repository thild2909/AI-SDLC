<?php

namespace Tests\Feature\Hidden;

use App\Database\DB;
use App\Database\Migrator;
use App\Models\Post;
use App\Models\User;
use Database\Seeders\DatabaseSeeder;
use Tests\TestCase;

/** BT-003 hidden acceptance tests: collision-safe slugs (AC-1..AC-3). */
final class SlugCollisionHiddenTest extends TestCase
{
    protected bool $seed = true;

    private function storeAs(User $user, string $title): \Tests\TestResponse
    {
        return $this->actingAs($user)->post('/posts', ['title' => $title, 'body' => 'Body of ' . $title, 'published_at' => '2026-01-01 00:00:00']);
    }

    private function editorUser(): User
    {
        return User::query()->where('email', 'editor@example.com')->first();
    }

    public function testAc1SecondHelloWorldGetsSuffix2AndRedirects(): void
    {
        $this->storeAs($this->editorUser(), 'Hello World')->assertRedirect('/posts/hello-world-2');
        $this->get('/posts/hello-world-2')->assertOk()->assertSee('Body of Hello World');
        $this->assertSame(['hello-world', 'hello-world-2'], Post::query()->withTrashed()->where('title', 'Hello World')->orderBy('id')->pluck('slug'));
    }

    public function testAc2SoftDeletedSlugIsStillTaken(): void
    {
        $editor = $this->editorUser();
        $this->storeAs($editor, 'Hello World')->assertRedirect('/posts/hello-world-2');
        $this->actingAs($editor)->delete('/posts/hello-world-2')->assertRedirect('/');
        $this->assertSame(1, (int) DB::scalar("SELECT count(*) FROM posts WHERE slug = 'hello-world-2' AND deleted_at IS NOT NULL"), 'post must be soft-deleted');
        $this->storeAs($editor, 'Hello World')->assertRedirect('/posts/hello-world-3');
    }

    public function testFirstFreeSuffixIsUsedAndSlugLikeTitlesAreRespected(): void
    {
        $editor = $this->editorUser();
        $this->storeAs($editor, 'Hello World 2')->assertRedirect('/posts/hello-world-2');
        $this->storeAs($editor, 'Hello Worldwide')->assertRedirect('/posts/hello-worldwide');
        $this->storeAs($editor, 'Hello World')->assertRedirect('/posts/hello-world-3');
        $this->storeAs($editor, 'hello   world!')->assertRedirect('/posts/hello-world-4');
        DB::statement("DELETE FROM posts WHERE slug = 'hello-world-3'");
        $this->storeAs($editor, 'Hello World')->assertRedirect('/posts/hello-world-3');
    }

    public function testExistingSlugsDoNotChangeOnUpdate(): void
    {
        $editor = $this->editorUser();
        $this->storeAs($editor, 'Hello World')->assertRedirect('/posts/hello-world-2');
        $this->actingAs($editor)->put('/posts/second-post', ['title' => 'Hello World', 'body' => 'renamed'])->assertRedirect('/posts/second-post');
        $this->assertSame('second-post', Post::find(2)?->slug);
        $this->assertSame('hello-world', Post::find(1)?->slug);
    }

    public function testAc3TenConcurrentRequestsGetDistinctSlugs(): void
    {
        $dir = sys_get_temp_dir() . '/bt003-' . bin2hex(random_bytes(6));
        mkdir($dir);
        $dbPath = $dir . '/concurrency.sqlite';
        $go = $dir . '/go';
        DB::connect($dbPath);
        (new Migrator())->run();
        (new DatabaseSeeder())->run();
        $editorId = $this->editorUser()->id;
        DB::statement('PRAGMA journal_mode = WAL');
        DB::disconnect();

        $script = __DIR__ . '/../support/store_post.php';
        $procs = [];
        for ($i = 0; $i < 10; $i++) {
            $p = proc_open([PHP_BINARY, $script, $dbPath, $go, (string) $editorId, 'Concurrent Title'], [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
            $this->assertTrue(is_resource($p), 'could not start a worker process');
            $procs[] = [$p, $pipes];
        }
        usleep(400_000);
        touch($go);
        $results = [];
        foreach ($procs as [$p, $pipes]) {
            $out = stream_get_contents($pipes[1]);
            $err = stream_get_contents($pipes[2]);
            fclose($pipes[1]);
            fclose($pipes[2]);
            proc_close($p);
            $results[] = json_decode((string) $out, true) ?? ['status' => 'worker crashed', 'error' => trim($out . ' ' . $err)];
        }

        DB::connect($dbPath);
        $slugs = Post::query()->withTrashed()->where('title', 'Concurrent Title')->pluck('slug');
        DB::disconnect();
        DB::connect(':memory:');
        @unlink($dbPath);
        @unlink($dbPath . '-wal');
        @unlink($dbPath . '-shm');
        @unlink($go);
        @rmdir($dir);

        foreach ($results as $r) {
            $this->assertSame(302, $r['status'], 'every concurrent store must redirect (no 500): ' . json_encode($r));
        }
        $this->assertCount(10, $slugs, '10 posts must exist');
        $this->assertCount(10, array_unique($slugs), 'slugs must be distinct');
        foreach ($slugs as $slug) {
            $this->assertTrue((bool) preg_match('/^concurrent-title(-\d+)?$/', $slug), "unexpected slug $slug");
        }
    }
}
