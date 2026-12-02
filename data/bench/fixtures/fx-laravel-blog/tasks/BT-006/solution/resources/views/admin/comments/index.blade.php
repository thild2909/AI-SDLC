<?php $__extends = 'layouts.admin'; $title = 'Comment moderation'; ?>
<h1>Comments awaiting moderation</h1>
<?php if (count($comments) === 0): ?>
    <p class="muted">No comments are waiting for moderation.</p>
<?php else: ?>
    <table class="table">
        <caption class="muted"><?= e($comments->total) ?> pending, oldest first</caption>
        <thead>
        <tr><th scope="col">Author</th><th scope="col">Comment</th><th scope="col">Post</th><th scope="col">Received</th><th scope="col">Actions</th></tr>
        </thead>
        <tbody>
        <?php foreach ($comments as $comment): ?>
            <?php $post = $comment->post(); ?>
            <tr>
                <td><?= e($comment->author_name) ?><br><span class="muted"><?= e($comment->author_email) ?></span></td>
                <td class="comment-body"><?= e($comment->body) ?></td>
                <td><?php if ($post !== null): ?><a href="<?= e($post->url()) ?>"><?= e($post->title) ?></a><?php endif; ?></td>
                <td><time datetime="<?= e($comment->created_at) ?>"><?= e(substr((string) $comment->created_at, 0, 16)) ?></time></td>
                <td>
                    <?= component('button', ['action' => '/admin/comments/' . $comment->id . '/approve', 'label' => 'Approve']) ?>
                    <?= component('button', ['action' => '/admin/comments/' . $comment->id . '/reject', 'label' => 'Reject', 'variant' => 'danger']) ?>
                </td>
            </tr>
        <?php endforeach; ?>
        </tbody>
    </table>
<?php endif; ?>
<?= component('pagination', ['paginator' => $comments]) ?>
