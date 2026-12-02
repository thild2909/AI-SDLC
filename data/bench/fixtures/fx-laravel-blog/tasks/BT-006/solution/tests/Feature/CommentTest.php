<?php

namespace Tests\Feature;

use App\Events\CommentPublished;
use App\Models\Comment;
use App\Support\Event;
use Tests\TestCase;

final class CommentTest extends TestCase
{
    protected bool $seed = true;

    public function testFirstTimeCommentIsHeldForModeration(): void
    {
        Event::fake();
        $response = $this->post('/posts/hello-world/comments', [
            'author_name' => 'Dora',
            'author_email' => 'dora@example.com',
            'body' => 'Nice one',
        ]);
        $response->assertRedirect('/posts/hello-world#comments');
        $this->followRedirects($response)->assertOk()->assertDontSee('Nice one')->assertSee('Your comment is awaiting moderation.');
        $this->assertCount(0, Event::dispatched(CommentPublished::class));
    }

    public function testKnownCommenterIsPublishedImmediately(): void
    {
        Event::fake();
        $response = $this->post('/posts/hello-world/comments', [
            'author_name' => 'Alice',
            'author_email' => 'alice@example.com',
            'body' => 'Me again',
        ]);
        $this->followRedirects($response)->assertOk()->assertSee('Me again')->assertSee('Comment posted.');
        $this->assertCount(1, Event::dispatched(CommentPublished::class));
    }

    public function testCommentValidation(): void
    {
        $before = Comment::query()->count();
        $this->post('/posts/hello-world/comments', ['author_name' => 'X', 'author_email' => 'not-an-email', 'body' => ''])
            ->assertSessionHasErrors(['author_email', 'body']);
        $this->assertSame($before, Comment::query()->count());
    }

    public function testCommentBodiesAreEscaped(): void
    {
        $this->post('/posts/hello-world/comments', ['author_name' => 'Mallory', 'author_email' => 'alice@example.com', 'body' => '<b>hi</b>']);
        $this->get('/posts/hello-world')->assertSee('&lt;b&gt;hi&lt;/b&gt;', false)->assertDontSee('<b>hi</b>', false);
    }
}
