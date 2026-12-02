<?php

namespace App\Http\Controllers;

use App\Http\Request;
use App\Http\Response;
use App\Models\Post;

final class FeedController extends Controller
{
    /** RSS 2.0 feed of the 20 latest published posts. */
    public function feed(Request $request): Response
    {
        $posts = Post::query()
            ->where('published_at', '<=', now())
            ->orderBy('published_at', 'desc')
            ->limit(20)
            ->get();

        return new Response(self::XML_DECLARATION . view_html('feed.rss', ['posts' => $posts]), 200,
            ['Content-Type' => 'application/rss+xml; charset=UTF-8']);
    }

    public function sitemap(Request $request): Response
    {
        $posts = Post::query()->where('published_at', '<=', now())->orderBy('id')->get();

        return new Response(self::XML_DECLARATION . view_html('feed.sitemap', ['posts' => $posts]), 200,
            ['Content-Type' => 'application/xml; charset=UTF-8']);
    }

    private const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>' . "\n";
}
