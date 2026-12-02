<?php

namespace Tests\Feature;

use Tests\TestCase;

final class FeedTest extends TestCase
{
    protected bool $seed = true;

    public function testFeedListsPublishedPosts(): void
    {
        $r = $this->get('/feed')->assertOk();
        $this->assertSame('application/rss+xml; charset=UTF-8', $r->header('Content-Type'));
        $this->assertStringContainsString('<title>Hello World</title>', $r->content());
        $this->assertStringNotContainsString('Draft Ideas', $r->content());
    }

    public function testSitemapListsPublishedPosts(): void
    {
        $r = $this->get('/sitemap.xml')->assertOk();
        $this->assertStringContainsString('<loc>/posts/hello-world</loc>', $r->content());
        $this->assertStringContainsString('<loc>/posts/second-post</loc>', $r->content());
        $this->assertStringNotContainsString('draft-ideas', $r->content());
    }

    public function testStylesheetIsServed(): void
    {
        $this->get('/css/app.css')->assertOk()->assertSee('--bg');
        $this->get('/css/missing.css')->assertNotFound();
    }
}
