<?php

namespace Tests\Feature;

use App\Events\CommentPublished;
use App\Models\Comment;
use App\Support\Event;
use App\Support\Markdown;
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

    public function testCommentsSupportMarkdown(): void
    {
        $this->post('/posts/hello-world/comments', [
            'author_name' => 'Dan',
            'author_email' => 'dan@example.com',
            'body' => "Some *emphasis*, **bold** and `code`.\n\n- [docs](https://example.com/docs)\n- two",
        ]);
        $this->get('/posts/hello-world')
            ->assertSee('<em>emphasis</em>', false)
            ->assertSee('<strong>bold</strong>', false)
            ->assertSee('<code>code</code>', false)
            ->assertSee('<ul><li>', false)
            ->assertSee('<a href="https://example.com/docs" rel="nofollow ugc noopener">docs</a>', false);
    }

    public function testRawHtmlAndUnsafeLinksAreNeutralised(): void
    {
        $html = Markdown::toHtml('<script>alert(1)</script> [x](javascript:alert(1)) `<b>`')->toHtml();
        $this->assertStringNotContainsString('<script', $html);
        $this->assertStringContainsString('&lt;script&gt;', $html);
        $this->assertStringNotContainsString('javascript:', $html);
        $this->assertStringContainsString('<code>&lt;b&gt;</code>', $html);
    }

    public function testLegacyStoredHtmlIsNotTrusted(): void
    {
        $this->post('/posts/hello-world/comments', ['author_name' => 'M', 'author_email' => 'm@example.com', 'body' => 'legacy']);
        \App\Database\DB::statement("UPDATE comments SET body = '<img src=x onerror=alert(1)>', body_html = '<img src=x onerror=alert(1)>' WHERE body = 'legacy'");
        $this->get('/posts/hello-world')->assertDontSee('<img src=x', false)->assertSee('&lt;img src=x onerror=alert(1)&gt;', false);
    }

    public function testPublicPagesSendContentSecurityPolicy(): void
    {
        $this->get('/posts/hello-world')->assertHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'");
    }
}
