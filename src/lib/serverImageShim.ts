// O gerador de PDF lê o tamanho da logo e da assinatura com `new Image()`, que só
// existe no navegador. No servidor (Deno) este substituto lê a largura e a altura
// direto do arquivo (PNG ou JPEG em data URL) e avisa "carregou" como o navegador.
// Outros formatos ou endereços http avisam "erro" — o PDF segue sem a imagem,
// como no app quando a imagem não abre.

const base64Bytes = (dataUrl: string, max = 65_536): Uint8Array | null => {
    const match = /^data:[^;,]*;base64,(.*)$/s.exec(dataUrl);
    if (!match) return null;
    const binary = atob(match[1].slice(0, Math.ceil(max / 3) * 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
};

export const imageSize = (dataUrl: string): { width: number; height: number } | null => {
    const bytes = base64Bytes(dataUrl);
    if (!bytes || bytes.length < 24) return null;
    // PNG: assinatura de 8 bytes; IHDR com largura e altura em 16..23.
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        const view = new DataView(bytes.buffer);
        return { width: view.getUint32(16), height: view.getUint32(20) };
    }
    // JPEG: procura o bloco SOF (C0..CF, menos C4, C8 e CC).
    if (bytes[0] === 0xff && bytes[1] === 0xd8) {
        let i = 2;
        while (i + 9 < bytes.length) {
            if (bytes[i] !== 0xff) { i++; continue; }
            const marker = bytes[i + 1];
            const length = (bytes[i + 2] << 8) | bytes[i + 3];
            if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                return { height: (bytes[i + 5] << 8) | bytes[i + 6], width: (bytes[i + 7] << 8) | bytes[i + 8] };
            }
            i += 2 + length;
        }
    }
    return null;
};

class ServerImage {
    width = 0;
    height = 0;
    naturalWidth = 0;
    naturalHeight = 0;
    onload: ((event?: unknown) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;
    private source = '';

    get src() { return this.source; }
    set src(value: string) {
        this.source = String(value ?? '');
        const size = imageSize(this.source);
        if (size) {
            this.width = this.naturalWidth = size.width;
            this.height = this.naturalHeight = size.height;
        }
        // Como o navegador: avisa depois que o código terminou de ligar onload/onerror.
        setTimeout(() => (size ? this.onload?.({}) : this.onerror?.({})), 0);
    }
}

export const installServerImageShim = () => {
    const scope = globalThis as unknown as { Image?: unknown };
    if (typeof scope.Image === 'undefined') scope.Image = ServerImage;
};
