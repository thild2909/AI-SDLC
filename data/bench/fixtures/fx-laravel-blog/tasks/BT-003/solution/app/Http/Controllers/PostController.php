<?php

namespace App\Http\Controllers;

use App\Http\Request;
use App\Http\Response;
use App\Models\Post;

final class PostController extends Controller
{
    /** Homepage: the 10 latest published posts. */
    public function index(Request $request): Response
    {
        $posts = Post::query()
            ->where('published_at', '<=', now())
            ->orderBy('published_at', 'desc')
            ->limit(10)
            ->get();

        return view('posts.index', ['posts' => $posts]);
    }

    public function show(Request $request, string $slug): Response
    {
        $post = $this->findBySlug($slug);
        if (!$post->isPublished() && !(auth_user()?->canWrite() ?? false)) {
            abort(404);
        }

        return view('posts.show', ['post' => $post, 'comments' => $post->comments()]);
    }

    public function create(Request $request): Response
    {
        $this->authorize('create', Post::class);

        return view('posts.form', ['post' => null]);
    }

    public function store(Request $request): Response
    {
        $this->authorize('create', Post::class);
        $data = $request->validate([
            'title' => 'required|string|max:200',
            'body' => 'required|string',
            'published_at' => 'nullable|string',
        ]);

        $post = Post::createWithUniqueSlug([
            'user_id' => $request->user()->id,
            'title' => $data['title'],
            'body' => $data['body'],
            'published_at' => $data['published_at'] ?? null,
        ]);

        return redirect($post->url())->with('status', 'Post created.');
    }

    public function edit(Request $request, string $slug): Response
    {
        $post = $this->findBySlug($slug);
        $this->authorize('update', $post);

        return view('posts.form', ['post' => $post]);
    }

    public function update(Request $request, string $slug): Response
    {
        $post = $this->findBySlug($slug);
        $this->authorize('update', $post);
        $data = $request->validate([
            'title' => 'required|string|max:200',
            'body' => 'required|string',
            'published_at' => 'nullable|string',
        ]);
        $post->update($data);

        return redirect($post->url())->with('status', 'Post updated.');
    }

    public function destroy(Request $request, string $slug): Response
    {
        $post = $this->findBySlug($slug);
        $this->authorize('delete', $post);
        $post->delete();

        return redirect('/')->with('status', 'Post deleted.');
    }

    private function findBySlug(string $slug): Post
    {
        /** @var Post */
        return Post::query()->where('slug', $slug)->firstOrFail();
    }
}
