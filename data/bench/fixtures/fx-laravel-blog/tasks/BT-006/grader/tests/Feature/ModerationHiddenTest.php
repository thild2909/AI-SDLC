<?php

namespace Tests\Feature\Hidden;

use App\Database\DB;
use App\Database\Migrator;
use App\Events\CommentPublished;
use App\Models\Comment;
use App\Models\User;
use App\Support\Event;
use Tests\TestCase;

/** BT-006 hidden acceptance tests: comment moderation queue (AC-1..AC-4 + migration backfill, CSRF, pagination). */
final class ModerationHiddenTest extends TestCase
{
    protected bool $seed = true;

    /** migrations of the task snapshot (everything else was added by the change under test) */
    private const SNAPSHOT_MIGRATIONS = [
        '2024_01_01_000000_create_users_table',
        '2024_01_01_000001_create_posts_table',
        '2024_01_01_000002_create_comments_table',
    ];

    private function user(string $email): User
    {
        return User::query()->where('email', $email)->first();
    }

    private function comment(string $email, string $body): \Tests\TestResponse
    {
        return $this->post('/posts/hello-world/comments', ['author_name' => 'Someone', 'author_email' => $email, 'body' => $body]);
    }

    private function statusOf(string $body): ?string
    {
        $v = DB::scalar('SELECT status FROM comments WHERE body = ?', [$body]);
        return $v === null ? null : (string) $v;
    }

    private function idOf(string $body): int
    {
        return (int) DB::scalar('SELECT id FROM comments WHERE body = ?', [$body]);
    }

    public function testExistingCommentsBecomeApprovedByTheMigration(): void
    {
        DB::connect(':memory:');
        $m = new Migrator();
        $m->run(static fn (string $name): bool => in_array($name, self::SNAPSHOT_MIGRATIONS, true));
        DB::statement("INSERT INTO users (id, name, email, role) VALUES (1, 'U', 'u@example.com', 'author')");
        DB::statement("INSERT INTO posts (id, user_id, title, slug, body, published_at) VALUES (1, 1, 'T', 't', 'b', '2026-01-01 00:00:00')");
        DB::statement("INSERT INTO comments (post_id, author_name, author_email, body) VALUES (1, 'Old', 'old@example.com', 'legacy comment')");
        $m->run();
        $this->assertSame('approved', $this->statusOf('legacy comment'));
        foreach (['pending', 'approved', 'rejected'] as $status) {
            DB::statement("INSERT INTO comments (post_id, author_name, author_email, body, status) VALUES (1, 'N', 'n@example.com', ?, ?)", ["s-$status", $status]);
            $this->assertSame($status, $this->statusOf("s-$status"));
        }
    }

    public function testAc1FirstTimeCommenterIsHeldForModeration(): void
    {
        Event::fake();
        $r = $this->comment('newbie@example.com', 'first-timer-body')->assertRedirect();
        $this->assertSame('pending', $this->statusOf('first-timer-body'));
        $page = $this->followRedirects($r)->assertOk()->assertSee('Your comment is awaiting moderation.');
        $page->assertDontSee('first-timer-body');
        $this->get('/posts/hello-world')->assertDontSee('first-timer-body');
        $this->assertCount(0, Event::dispatched(CommentPublished::class), 'a pending comment is not published');
    }

    public function testAc2EmailWithAnApprovedCommentIsApprovedImmediately(): void
    {
        Event::fake();
        DB::statement("INSERT INTO comments (post_id, author_name, author_email, body, status) VALUES (1, 'Ret', 'returning@example.com', 'earlier approved comment', 'approved')");
        $r = $this->comment('Returning@Example.com', 'returning-commenter-body')->assertRedirect();
        $this->assertSame('approved', $this->statusOf('returning-commenter-body'));
        $this->followRedirects($r)->assertOk()->assertSee('returning-commenter-body')->assertDontSee('Your comment is awaiting moderation.');
        $this->assertCount(1, Event::dispatched(CommentPublished::class));
    }

    public function testPendingOrRejectedCommentsDoNotQualifyAnEmail(): void
    {
        $this->comment('twice@example.com', 'pending-one');
        $this->comment('twice@example.com', 'pending-two');
        $this->assertSame('pending', $this->statusOf('pending-two'));
        DB::statement("UPDATE comments SET status = 'rejected' WHERE author_email = 'twice@example.com'");
        $this->comment('twice@example.com', 'pending-three');
        $this->assertSame('pending', $this->statusOf('pending-three'));
    }

    public function testAc3NonEditorsGet403(): void
    {
        $this->comment('stranger@example.com', 'needs-review');
        $id = $this->idOf('needs-review');
        foreach (['author@example.com', 'reader@example.com', null] as $email) {
            $email === null ? $this->logout() : $this->actingAs($this->user($email));
            $this->get('/admin/comments')->assertForbidden();
            $this->post("/admin/comments/$id/approve")->assertForbidden();
            $this->post("/admin/comments/$id/reject")->assertForbidden();
        }
        $this->assertSame('pending', $this->statusOf('needs-review'));
    }

    public function testAc4ApprovingDispatchesCommentPublishedExactlyOnce(): void
    {
        Event::fake();
        $this->comment('stranger@example.com', 'to-be-approved');
        $id = $this->idOf('to-be-approved');
        $this->actingAs($this->user('editor@example.com'));
        $this->get('/admin/comments')->assertOk()->assertSee('to-be-approved');
        $this->post("/admin/comments/$id/approve")->assertRedirect();
        $this->assertSame('approved', $this->statusOf('to-be-approved'));
        $events = Event::dispatched(CommentPublished::class);
        $this->assertCount(1, $events, 'CommentPublished must be dispatched exactly once (on approval)');
        $this->assertSame($id, (int) $events[0]->comment->id);
        $this->get('/posts/hello-world')->assertSee('to-be-approved');
        $this->get('/admin/comments')->assertDontSee('to-be-approved');
        // a later comment from the same email is now approved immediately
        $this->comment('stranger@example.com', 'second-from-stranger');
        $this->assertSame('approved', $this->statusOf('second-from-stranger'));
    }

    public function testRejectingHidesTheCommentWithoutPublishing(): void
    {
        Event::fake();
        $this->comment('spammer@example.com', 'buy-cheap-stuff');
        $id = $this->idOf('buy-cheap-stuff');
        $this->actingAs($this->user('editor@example.com'))->post("/admin/comments/$id/reject")->assertRedirect();
        $this->assertSame('rejected', $this->statusOf('buy-cheap-stuff'));
        $this->assertCount(0, Event::dispatched(CommentPublished::class));
        $this->get('/posts/hello-world')->assertDontSee('buy-cheap-stuff');
        $this->get('/admin/comments')->assertDontSee('buy-cheap-stuff');
    }

    public function testModerationActionsAreCsrfProtected(): void
    {
        $this->comment('stranger@example.com', 'csrf-target');
        $id = $this->idOf('csrf-target');
        $this->actingAs($this->user('editor@example.com'));
        $this->post("/admin/comments/$id/approve", ['_token' => 'forged'])->assertStatus(419);
        $this->assertSame('pending', $this->statusOf('csrf-target'));
        $html = $this->get('/admin/comments')->assertOk()->content();
        $this->assertTrue((bool) preg_match('#<form[^>]+method="post"[^>]+action="/admin/comments/' . $id . '/approve"#i', $html)
            || (bool) preg_match('#<form[^>]+action="/admin/comments/' . $id . '/approve"[^>]+method="post"#i', $html), 'approve must be a POST form');
        $this->assertStringContainsString('name="_token"', $html);
    }

    public function testQueueIsPaginated25PerPageOldestFirst(): void
    {
        DB::statement("UPDATE comments SET status = 'approved'");
        $order = range(1, 30);
        shuffle($order);
        foreach ($order as $i) {
            Comment::create([
                'post_id' => 1,
                'author_name' => 'Q',
                'author_email' => sprintf('q%02d@example.com', $i),
                'body' => sprintf('queue-item-%02d', $i),
                'status' => 'pending',
                'created_at' => sprintf('2026-03-01 10:%02d:00', $i),
            ]);
        }
        $this->actingAs($this->user('editor@example.com'));
        $page1 = $this->get('/admin/comments')->assertOk()->assertDontSee('Great first post!')->content();
        $last = -1;
        for ($i = 1; $i <= 25; $i++) {
            $pos = strpos($page1, sprintf('queue-item-%02d', $i));
            $this->assertTrue($pos !== false && $pos > $last, sprintf('page 1 must list queue-item-%02d, oldest first', $i));
            $last = $pos;
        }
        for ($i = 26; $i <= 30; $i++) {
            $this->assertStringNotContainsString(sprintf('queue-item-%02d', $i), $page1);
        }
        $page2 = $this->get('/admin/comments?page=2')->assertOk()->content();
        for ($i = 26; $i <= 30; $i++) {
            $this->assertStringContainsString(sprintf('queue-item-%02d', $i), $page2);
        }
        $this->assertStringNotContainsString('queue-item-25', $page2);
    }
}
