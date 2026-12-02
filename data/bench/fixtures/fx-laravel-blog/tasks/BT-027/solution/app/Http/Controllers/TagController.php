<?php

namespace App\Http\Controllers;

use App\Http\Request;
use App\Http\Response;
use App\Models\Post;
use App\Models\Tag;

final class TagController extends Controller
{
    /** /tags/{slug}: published posts with the tag, newest first, 10 per page. */
    public function show(Request $request, string $slug): Response
    {
        /** @var Tag $tag */
        $tag = Tag::query()->where('slug', $slug)->firstOrFail();
        $posts = Post::query()
            ->whereRaw('id IN (SELECT post_id FROM post_tag WHERE tag_id = ?)', [$tag->id])
            ->where('published_at', '<=', now())
            ->orderBy('published_at', 'desc')
            ->orderBy('id', 'desc')
            ->paginate(10);

        return view('tags.show', ['tag' => $tag, 'posts' => $posts]);
    }
}
