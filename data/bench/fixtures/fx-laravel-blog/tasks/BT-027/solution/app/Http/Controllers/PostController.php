<?php

namespace App\Http\Controllers;

use App\Database\DB;
use App\Http\Request;
use App\Http\Response;
use App\Models\Post;
use App\Models\Tag;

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

        return view('posts.show', ['post' => $post, 'comments' => $post->comments(), 'tags' => $post->tags()]);
    }

    public function create(Request $request): Response
    {
        $this->authorize('create', Post::class);

        return view('posts.form', ['post' => null, 'tags' => '']);
    }

    public function store(Request $request): Response
    {
        $this->authorize('create', Post::class);
        $data = $request->validate([
            'title' => 'required|string|max:200',
            'body' => 'required|string',
            'published_at' => 'nullable|string',
            'tags' => 'nullable|string|max:500',
        ]);
        $tags = Tag::parse($data['tags'] ?? null);

        $post = DB::transaction(static function () use ($request, $data, $tags): Post {
            $post = Post::create([
                'user_id' => $request->user()->id,
                'title' => $data['title'],
                'body' => $data['body'],
                'published_at' => $data['published_at'] ?? null,
            ]);
            $post->syncTags($tags);
            return $post;
        });

        return redirect($post->url())->with('status', 'Post created.');
    }

    public function edit(Request $request, string $slug): Response
    {
        $post = $this->findBySlug($slug);
        $this->authorize('update', $post);

        return view('posts.form', ['post' => $post, 'tags' => implode(', ', array_map(static fn (Tag $t) => $t->name, $post->tags()))]);
    }

    public function update(Request $request, string $slug): Response
    {
        $post = $this->findBySlug($slug);
        $this->authorize('update', $post);
        $data = $request->validate([
            'title' => 'required|string|max:200',
            'body' => 'required|string',
            'published_at' => 'nullable|string',
            'tags' => 'nullable|string|max:500',
        ]);
        $tags = Tag::parse($data['tags'] ?? null);
        unset($data['tags']);

        DB::transaction(static function () use ($post, $data, $tags): void {
            $post->update($data);
            $post->syncTags($tags);
        });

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
