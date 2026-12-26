/**
 * A stand-in for the host's side of pictures in comments: keeps what a page adds (`picture.add`)
 * and answers as the extension does. `window.__pictures.hold` lets its answers wait until
 * `release()`; `refuse` is what it says of the next one instead of taking it. Loaded before the
 * page's bundle. Every picture drawn here is a few flat pixels; a page is told one address for all
 * of them (the part after `#` is no part of an address of this kind).
 */
{
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = [4, 3];
  const paint = (color) => {
    const pen = canvas.getContext('2d');
    pen.fillStyle = color;
    pen.fillRect(0, 0, 4, 3);
    return canvas.toDataURL('image/png');
  };
  window.__anyPicture = `${paint('steelblue')}#`;
  document.getElementById('app').dataset.draftPictures = window.__anyPicture;

  const waiting = [];
  const host = (window.__pictures = {
    added: [],
    hold: false,
    refuse: undefined,
    release: async () => {
      host.hold = false;
      for (const answer of waiting.splice(0)) answer();
      await window.wait(40);
    },
  });
  const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  const answer = async ({ addId, data, name }) => {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const sha256 = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    const picture = { sha256, kind: 'png', ...(name ? { name } : {}) };
    const refused = host.refuse;
    host.refuse = undefined;
    if (!refused) host.added.push(picture);
    window.postMessage(
      refused
        ? { type: 'picture.refused', addId, message: refused }
        : { type: 'picture.added', addId, picture },
      '*',
    );
  };
  const api = window.acquireVsCodeApi();
  window.acquireVsCodeApi = () => ({
    ...api,
    postMessage: (message) => {
      api.postMessage(message);
      if (message.type !== 'picture.add') return;
      if (host.hold) waiting.push(() => void answer(message));
      else void answer(message);
    },
  });

  /** A picture file of one colour. */
  window.pictureFile = (name, color = 'tomato') => {
    const bytes = Uint8Array.from(atob(paint(color).split(',')[1]), (c) => c.charCodeAt(0));
    return new File([bytes], name, { type: 'image/png' });
  };
  const carrying = (files, words) => {
    const data = new DataTransfer();
    for (const file of files) data.items.add(file);
    if (words) data.setData('text/plain', words);
    return data;
  };
  /** Each true when the page took it. */
  window.pasteInto = async (field, files, words) => {
    const event = new ClipboardEvent('paste', {
      clipboardData: carrying(files, words),
      bubbles: true,
      cancelable: true,
    });
    field.dispatchEvent(event);
    await window.wait(80);
    return event.defaultPrevented;
  };
  window.dropOn = async (target, files) => {
    const event = new DragEvent('drop', {
      dataTransfer: carrying(files),
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(event);
    await window.wait(80);
    return event.defaultPrevented;
  };
  window.chooseFor = async (root, files) => {
    const input = root.querySelector('input[type="file"]');
    input.files = carrying(files).files;
    input.dispatchEvent(new Event('change'));
    await window.wait(80);
  };
  /** The small pictures in `root`, by what a screen reader says. */
  window.picturesIn = (root) =>
    [...root.querySelectorAll('.palimtex-picture > img')].map((img) => img.alt);
}
