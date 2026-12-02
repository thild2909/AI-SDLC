<?php

namespace Tests\Feature;

use App\Events\CommentPublished;
use App\Models\Comment;
use App\Support\Event;
use Tests\TestCase;

final class CommentTest extends TestCase
{
    protected bool $seed = true;

    public function testGuestCanCommentAndTheCommentIsShown(): void
    {
        Event::fake();
        $response = $this->post('/posts/hello-world/comments', [
            'author_name' => 'Carol',
            'author_email' => 'carol@example.com',
            'body' => 'Nice one',
        ]);
        $response->assertRedirect('/posts/hello-world#comments');
        $this->followRedirects($response)->assertOk()->assertSee('Nice one')->assertSee('Comment posted.');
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
        $this->post('/posts/hello-world/comments', ['author_name' => 'Mallory', 'author_email' => 'm@example.com', 'body' => '<b>hi</b>']);
        $this->get('/posts/hello-world')->assertSee('&lt;b&gt;hi&lt;/b&gt;', false)->assertDontSee('<b>hi</b>', false);
    }
}
