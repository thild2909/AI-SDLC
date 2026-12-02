<?php

namespace Tests\Feature;

use App\Database\DB;
use App\Models\User;
use Tests\TestCase;

final class TrashTest extends TestCase
{
    protected bool $seed = true;

    public function testSoftDeletedPostsMoveToTrashAndCanBeRestored(): void
    {
        $editor = User::query()->where('email', 'editor@example.com')->first();
        $id = (int) DB::scalar("SELECT id FROM posts WHERE slug = 'second-post'");
        $this->actingAs($editor)->delete('/posts/second-post')->assertRedirect('/');
        $this->get('/')->assertDontSee('Second Post');
        $this->get('/feed')->assertDontSee('Second Post');
        $this->get('/admin/posts/trash')->assertOk()->assertSee('Second Post');
        $this->post("/admin/posts/$id/restore")->assertRedirect('/admin/posts/trash');
        $this->get('/')->assertSee('Second Post');
    }

    public function testTrashIsForEditorsOnly(): void
    {
        $this->actingAs(User::query()->where('email', 'author@example.com')->first());
        $this->get('/admin/posts/trash')->assertForbidden();
        $this->post('/admin/posts/1/restore')->assertForbidden();
        $this->delete('/admin/posts/1')->assertForbidden();
    }
}
