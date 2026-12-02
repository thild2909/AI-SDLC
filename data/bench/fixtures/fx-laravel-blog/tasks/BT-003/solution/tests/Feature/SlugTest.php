<?php

namespace Tests\Feature;

use App\Models\Post;
use App\Models\User;
use Tests\TestCase;

final class SlugTest extends TestCase
{
    protected bool $seed = true;

    public function testDuplicateTitleGetsNumberedSlug(): void
    {
        $author = User::query()->where('email', 'author@example.com')->first();
        $this->actingAs($author)
            ->post('/posts', ['title' => 'Hello World', 'body' => 'Again', 'published_at' => '2026-01-01 00:00:00'])
            ->assertRedirect('/posts/hello-world-2');
        $this->assertSame('hello-world', Post::query()->where('title', 'Hello World')->orderBy('id')->first()?->slug);
    }

    public function testSoftDeletedSlugsStayTaken(): void
    {
        $post = Post::create(['user_id' => 1, 'title' => 'Hello World', 'body' => 'x']);
        $this->assertSame('hello-world-2', $post->slug);
        $post->delete();
        $this->assertSame('hello-world-3', Post::create(['user_id' => 1, 'title' => 'Hello World', 'body' => 'x'])->slug);
    }
}
