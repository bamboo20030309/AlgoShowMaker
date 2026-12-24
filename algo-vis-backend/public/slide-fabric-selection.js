// Native Fabric controls over geometry-only proxies. Content stays in its renderer;
// this editor-only canvas is never part of the saved deck or exported slide.
(function () {
  const DRAG_DISTANCE = 6; // CSS screen pixels, independent of slide zoom.
  function installDragThreshold(canvas, onDoubleClick) {
    let gesture = null, lastClick = null;
    const transform = canvas._transformObject;
    canvas.on('mouse:down', ({ e, target }) => {
      if (e.button !== 0) return;
      gesture = { x: e.clientX, y: e.clientY, target, control: !!target?.__corner, moved: false };
    });
    canvas._transformObject = function (event) {
      if (gesture && this._currentTransform?.action === 'drag' && !gesture.moved) {
        if (Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) <= DRAG_DISTANCE) return;
        gesture.moved = true;
      }
      return transform.call(this, event);
    };
    canvas.on('mouse:up', ({ e }) => {
      const click = gesture;
      gesture = null;
      if (!click || click.control || click.moved || !click.target || e.button !== 0
        || Math.hypot(e.clientX - click.x, e.clientY - click.y) > DRAG_DISTANCE) { lastClick = null; return; }
      const now = performance.now();
      if (lastClick?.target === click.target && now - lastClick.time <= 350
        && Math.hypot(e.clientX - lastClick.x, e.clientY - lastClick.y) <= DRAG_DISTANCE) {
        lastClick = null;
        onDoubleClick?.(click.target, e);
      } else lastClick = { target: click.target, x: e.clientX, y: e.clientY, time: now };
    });
  }
  function create(main, adapter, bleed) {
    const element = document.createElement('canvas');
    const host = main.lowerCanvasEl.closest('.fabric-host');
    host.parentElement.appendChild(element);
    const canvas = new fabric.Canvas(element, { width: 1, height: 1,
      selection: false, preserveObjectStacking: true, renderOnAddRemove: false });
    canvas.getRetinaScaling = () => main.getRetinaScaling();
    canvas._isRetinaScaling = () => canvas.getRetinaScaling() !== 1;
    if (main.__asmRasterScale !== undefined) canvas._initRetinaScaling = main._initRetinaScaling.bind(canvas);
    let backingScale = null;
    installDragThreshold(canvas);
    canvas.wrapperEl.classList.add('asm-native-selection-controls');
    Object.assign(canvas.wrapperEl.style, { position:'absolute', left:`${-bleed}px`, top:`${-bleed}px`, zIndex:'100002', pointerEvents:'none' });
    canvas.upperCanvasEl.style.pointerEvents = 'none';
    canvas.setViewportTransform(main.viewportTransform.slice());
    let enabled = false, editing = false, signature = '', initialMatrix;
    const ids = new WeakMap(); let nextId = 0;
    const selectionRect = item => item.kind === 'widget'
      ? window.AlgoStructureRenderer.getWidgetGeometry(item.widget).selection : {};
    const fingerprint = items => JSON.stringify(items.map(item => {
      if (item.kind === 'widget') return ['w',item.widget.id,item.widget.x,item.widget.y,item.widget.w,item.widget.h,item.widget.angle || 0,item.widget.skewX || 0,selectionRect(item)];
      if (!ids.has(item.object)) ids.set(item.object,++nextId);
      return ['f',ids.get(item.object), ...item.object.calcTransformMatrix()].map(v => typeof v==='number' ? Math.round(v*10000)/10000 : v);
    }));
    function sync(items) {
      if (editing) return;
      const currentBleed = main.__asmBleed ?? bleed;
      canvas.wrapperEl.style.left = canvas.wrapperEl.style.top = `${-currentBleed}px`;
      if (canvas.width !== main.width || canvas.height !== main.height || backingScale !== main.getRetinaScaling()) {
        backingScale = main.getRetinaScaling();
        canvas.setDimensions({ width: main.width, height: main.height });
      }
      canvas.setViewportTransform(main.viewportTransform.slice());
      enabled = items.some(item => item.kind === 'widget') && document.body.classList.contains('asm-edit-mode');
      canvas.wrapperEl.hidden = !enabled;
      if (!enabled) return;
      // A code viewport has independent width and height, unlike a scaled group.
      canvas.uniformScaling = !(items.length === 1 && items[0].kind === 'widget'
        && items[0].widget.type === 'code');
      const key = fingerprint(items);
      if (canvas.getActiveObject()) adapter.configure(canvas.getActiveObject());
      if (key === signature) { canvas.requestRenderAll(); return; }
      signature = key;
      canvas.discardActiveObject(); canvas.clear();
      const proxies = items.map(item => {
        const box = selectionRect(item);
        const rect = new fabric.Rect({ originX:'center', originY:'center', fill:null, stroke:null, strokeWidth:0,
          width:item.kind==='widget' ? box.width : item.object.width + (item.object.strokeWidth || 0),
          height:item.kind==='widget' ? box.height : item.object.height + (item.object.strokeWidth || 0),
          excludeFromExport:true });
        if (item.kind === 'widget') {
          const center = window.AlgoStructureRenderer.getWidgetGeometry(item.widget).center;
          rect.set({ left:center.x, top:center.y, angle:item.widget.angle || 0, skewX:item.widget.skewX || 0 });
        }
        else {
          const t = fabric.util.qrDecompose(item.object.calcTransformMatrix());
          rect.set({ left:t.translateX, top:t.translateY, angle:t.angle, scaleX:Math.abs(t.scaleX), scaleY:Math.abs(t.scaleY),
            skewX:t.skewX, flipX:t.scaleX<0, flipY:t.scaleY<0 });
        }
        rect.setCoords(); canvas.add(rect); return rect;
      });
      const active = proxies.length===1 ? proxies[0] : new fabric.ActiveSelection(proxies,{canvas});
      adapter.configure(active); canvas.setActiveObject(active); canvas.renderAll();
    }
    const stop = e => { e.preventDefault(); e.stopImmediatePropagation(); };
    let suppressClickUntil = 0;
    function down(e) {
      if (!enabled || e.button!==0 || e.ctrlKey || e.metaKey || e.shiftKey || !adapter.allow(e)) return;
      canvas.calcOffset();
      const active = canvas.getActiveObject();
      const corner = active?._findTargetCorner(canvas.getPointer(e,true));
      if (!corner && !adapter.bodyHit(e)) return;
      adapter.start(); initialMatrix = active.calcTransformMatrix().slice(); editing = true;
      main.__asmNativeSelectionEditing = true;
      canvas._onMouseDown(e); stop(e); return true;
    }
    function move(e) {
      if (!editing) return;
      canvas._onMouseMove(e); stop(e);
    }
    function changed(event) {
      const active = canvas.getActiveObject();
      // 拖曳移動時交給投影片頁做貼齊（物件、投影片邊界與中線），再把位移套回內容。
      if (event?.transform?.action === 'drag') adapter.snapMove?.(active, event.e);
      else if (/scale/.test(event?.transform?.action || '')) adapter.snapResize?.(event, canvas);
      const matrix = fabric.util.multiplyTransformMatrices(active.calcTransformMatrix(), fabric.util.invertTransform(initialMatrix));
      adapter.transform(matrix); canvas.renderAll();
    }
    canvas.on('object:moving',changed); canvas.on('object:scaling',changed); canvas.on('object:rotating',changed);
    function up(e) {
      if (!editing) return;
      const nativeMoved = !!canvas._currentTransform?.actionPerformed;
      canvas._onMouseUp(e);
      adapter.end(); signature = fingerprint(adapter.items());
      editing = false; main.__asmNativeSelectionEditing = false;
      // Tiny click jitter must not consume the click/double-click that opens an editor.
      suppressClickUntil = nativeMoved ? performance.now()+250 : 0; stop(e);
    }
    const click = e => { if(performance.now()<suppressClickUntil) { suppressClickUntil=0; stop(e); } };
    const mouse = e => { if(editing) stop(e); };
    document.addEventListener('pointerdown',down,true); document.addEventListener('pointermove',move,true);
    document.addEventListener('pointerup',up,true); document.addEventListener('pointercancel',up,true);
    document.addEventListener('mousedown',mouse,true); document.addEventListener('mousemove',mouse,true);
    document.addEventListener('click',click,true);
    return { canvas, sync, down, dispose() {
      document.removeEventListener('pointerdown',down,true); document.removeEventListener('pointermove',move,true);
      document.removeEventListener('pointerup',up,true); document.removeEventListener('pointercancel',up,true);
      document.removeEventListener('mousedown',mouse,true); document.removeEventListener('mousemove',mouse,true);
      document.removeEventListener('click',click,true);
      // Fabric 的 dispose 會把 lowerCanvasEl 放回原位；不移除的話每換一頁就留下一張
      // 跟工作區一樣大的畫布，越積越多，換頁動畫會卡到幾乎不動。
      const element = canvas.lowerCanvasEl;
      canvas.dispose(); canvas.wrapperEl?.remove(); element?.remove();
    } };
  }
  window.ASMFabricSelection = {create, installDragThreshold, DRAG_DISTANCE};
})();
