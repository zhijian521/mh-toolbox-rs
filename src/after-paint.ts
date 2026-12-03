/** 把后续工作放到绘制机会之后；隐藏窗口不依赖暂停的动画帧。 */
export function afterPaint(): Promise<void> {
    return new Promise((resolve) => {
        if (document.hidden) {
            setTimeout(resolve, 0);
            return;
        }
        const frame = requestAnimationFrame(() => {
            clearTimeout(timer);
            setTimeout(resolve, 0);
        });
        // 排帧后最小化窗口也不能让启动或关窗一直等待。
        const timer = setTimeout(() => {
            cancelAnimationFrame(frame);
            resolve();
        }, 100);
    });
}
