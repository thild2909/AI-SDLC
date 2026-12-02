<?php /** A POST form rendered as a single button. @var string $action @var string $label @var string|null $method @var string|null $variant */ ?>
<form method="POST" action="<?= e($action) ?>" class="inline-form">
    <?= csrf_field() ?>
    <?php if (!empty($method)): ?><?= method_field($method) ?><?php endif; ?>
    <button type="submit" class="btn <?= e(isset($variant) ? 'btn-' . $variant : '') ?>"><?= e($label) ?></button>
</form>
