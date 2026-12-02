<?php

namespace Tests\Feature;

use App\Database\DB;
use App\Events\CommentPublished;
use App\Models\User;
use App\Support\Event;
use Tests\TestCase;

final class ModerationTest extends TestCase
{
    protected bool $seed = true;

    public function testEditorApprovesPendingComment(): void
    {
        Event::fake();
        $this->post('/posts/hello-world/comments', ['author_name' => 'Dora', 'author_email' => 'dora@example.com', 'body' => 'Pending one']);
        $id = (int) DB::scalar("SELECT id FROM comments WHERE body = 'Pending one'");
        $this->actingAs(User::query()->where('email', 'editor@example.com')->first());
        $this->get('/admin/comments')->assertOk()->assertSee('Pending one')->assertSee('Approve')->assertSee('Reject');
        $this->post("/admin/comments/$id/approve")->assertRedirect('/admin/comments');
        $this->get('/posts/hello-world')->assertSee('Pending one');
        $this->assertCount(1, Event::dispatched(CommentPublished::class));
    }

    public function testNonEditorsCannotModerate(): void
    {
        $this->actingAs(User::query()->where('email', 'author@example.com')->first());
        $this->get('/admin/comments')->assertForbidden();
        $this->post('/admin/comments/1/approve')->assertForbidden();
    }
}
