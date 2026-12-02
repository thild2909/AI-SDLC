<?php

namespace App\Http\Controllers\Admin;

use App\Http\Controllers\Controller;
use App\Http\Request;
use App\Http\Response;
use App\Models\Post;

/** /admin/posts — editors only (route middleware role:editor). */
final class PostController extends Controller
{
    public function index(Request $request): Response
    {
        $posts = Post::query()->orderBy('created_at', 'desc')->orderBy('id', 'desc')->paginate(25);

        return view('admin.posts.index', ['posts' => $posts]);
    }

    public function trash(Request $request): Response
    {
        $posts = Post::query()->onlyTrashed()->orderBy('deleted_at', 'desc')->orderBy('id', 'desc')->paginate(25);

        return view('admin.posts.trash', ['posts' => $posts]);
    }

    public function restore(Request $request, string $id): Response
    {
        /** @var Post $post */
        $post = Post::query()->onlyTrashed()->where('id', (int) $id)->firstOrFail();
        $post->restore();

        return redirect('/admin/posts/trash')->with('status', 'Post restored.');
    }

    public function forceDelete(Request $request, string $id): Response
    {
        /** @var Post $post */
        $post = Post::query()->onlyTrashed()->where('id', (int) $id)->firstOrFail();
        $post->forceDelete();

        return redirect('/admin/posts/trash')->with('status', 'Post deleted permanently.');
    }
}
