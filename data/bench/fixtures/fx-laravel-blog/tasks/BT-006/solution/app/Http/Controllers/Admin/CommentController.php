<?php

namespace App\Http\Controllers\Admin;

use App\Events\CommentPublished;
use App\Http\Controllers\Controller;
use App\Http\Request;
use App\Http\Response;
use App\Models\Comment;

/** Moderation queue: /admin/comments (CommentPolicy@moderate). */
final class CommentController extends Controller
{
    public function index(Request $request): Response
    {
        $this->authorize('moderate', Comment::class);
        $comments = Comment::query()->where('status', Comment::PENDING)->orderBy('created_at')->orderBy('id')->paginate(25);

        return view('admin.comments.index', ['comments' => $comments]);
    }

    public function approve(Request $request, string $id): Response
    {
        $this->authorize('moderate', Comment::class);
        $comment = $this->pending($id);
        $comment->update(['status' => Comment::APPROVED]);
        CommentPublished::dispatch($comment);

        return redirect('/admin/comments')->with('status', 'Comment approved.');
    }

    public function reject(Request $request, string $id): Response
    {
        $this->authorize('moderate', Comment::class);
        $this->pending($id)->update(['status' => Comment::REJECTED]);

        return redirect('/admin/comments')->with('status', 'Comment rejected.');
    }

    private function pending(string $id): Comment
    {
        /** @var Comment */
        return Comment::query()->where('id', (int) $id)->where('status', Comment::PENDING)->firstOrFail();
    }
}
