import react from '@vitejs/plugin-react';
const api = 'http://127.0.0.1:5000';
export default { plugins: [react()], server: { proxy: { '/api': api, '/clips': api, '/auth': api } } };
