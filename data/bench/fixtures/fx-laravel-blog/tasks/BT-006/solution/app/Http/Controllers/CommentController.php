<?php

namespace App\Http\Controllers;

use App\Events\CommentPublished;
use App\Http\Request;
use App\Http\Response;
use App\Models\Comment;
use App\Models\Post;

final class CommentController extends Controller
{
    public function store(Request $request, string $slug): Response
    {
        /** @var Post $post */
        $post = Post::query()->where('slug', $slug)->firstOrFail();
        if (!$post->isPublished()) {
            abort(404);
        }
        $data = $request->validate([
            'author_name' => 'required|string|max:100',
            'author_email' => 'required|email|max:255',
            'body' => 'required|string|max:5000',
        ]);
        $email = strtolower($data['author_email']);
        $approved = Comment::emailIsTrusted($email);

        $comment = Comment::create([
            'post_id' => $post->id,
            'author_name' => $data['author_name'],
            'author_email' => $email,
            'body' => $data['body'],
            'status' => $approved ? Comment::APPROVED : Comment::PENDING,
        ]);
        if (!$approved) {
            return redirect($post->url() . '#comments')->with('status', 'Your comment is awaiting moderation.');
        }
        CommentPublished::dispatch($comment);

        return redirect($post->url() . '#comments')->with('status', 'Comment posted.');
    }
}
