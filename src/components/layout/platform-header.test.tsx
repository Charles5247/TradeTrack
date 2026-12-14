// @vitest-environment jsdom
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {beforeEach,expect,it,vi} from 'vitest';
const state=vi.hoisted(()=>({
  role:'platform_owner',
  id:'user-1',
  organization_id:'org-1' as string|undefined,
  status:'active',
  pathname:'/dashboard',
  assistantPanelOpen:false,
  sync:vi.fn(),
  open:vi.fn(),
  mobileToggle:vi.fn(),
  assistantToggle:vi.fn(),
  hasUnsyncedDraft:vi.fn(),
  clearAiPointers:vi.fn(),
  clearCachedSession:vi.fn(),
  clearOfflineAuthSession:vi.fn(),
  signOut:vi.fn(),
  push:vi.fn(),
  setUser:vi.fn(),
}));
vi.mock('next/navigation',()=>({useRouter:()=>({push:state.push}),usePathname:()=>state.pathname}));
vi.mock('next-themes',()=>({useTheme:()=>({theme:'light',setTheme:vi.fn()})}));
vi.mock('@/lib/offline/sync-engine',()=>({syncEngine:{sync:state.sync}}));
vi.mock('@/lib/offline/db',()=>({clearCachedSession:state.clearCachedSession}));
vi.mock('@/lib/offline/auth-cache',()=>({clearOfflineAuthSession:state.clearOfflineAuthSession}));
vi.mock('@/lib/supabase/client',()=>({createClient:()=>({auth:{signOut:state.signOut}})}));
vi.mock('@/lib/ai/stock-review-draft',()=>({
  hasUnsyncedStockReviewDraft:state.hasUnsyncedDraft,
  clearAiLocalStoragePointers:state.clearAiPointers,
}));
vi.mock('@/lib/utils/network',()=>({requireOnline:()=>true}));
vi.mock('@/hooks/use-online-status',()=>({useOnlineStatus:()=>true}));
vi.mock('@/components/shared/language-select',()=>({LanguageSelect:()=>null}));
vi.mock('@/components/ui/dropdown-menu',()=>({
  DropdownMenu:({children}:{children:React.ReactNode})=><div>{children}</div>,
  DropdownMenuTrigger:({children}:{children:React.ReactNode})=><div>{children}</div>,
  DropdownMenuContent:({children}:{children:React.ReactNode})=><div>{children}</div>,
  DropdownMenuItem:({children,onClick,className}:{children:React.ReactNode;onClick?:()=>void;className?:string})=>(
    <button type="button" className={className} onClick={onClick}>{children}</button>
  ),
  DropdownMenuLabel:({children}:{children:React.ReactNode})=><div>{children}</div>,
  DropdownMenuSeparator:()=><hr />,
}));
vi.mock('@/store',()=>({
  useAuthStore:()=>({user:{id:state.id,role:state.role,status:state.status,organization_id:state.organization_id,full_name:'Xavier'},setUser:state.setUser}),
  useUIStore:()=>({
    toggleSidebar:vi.fn(),
    mobileSidebarOpen:false,
    toggleMobileSidebar:state.mobileToggle,
    setCommandPaletteOpen:state.open,
    assistantPanelOpen:state.assistantPanelOpen,
    toggleAssistantPanel:state.assistantToggle,
  }),
  useNotificationStore:()=>({unreadCount:0}),useSyncStore:()=>({syncStatus:'synced',pendingCount:2}),
}));
vi.mock('@/i18n',()=>({useI18n:()=>({t:{nav:{},header:new Proxy({},{get:(_t,k)=>String(k)})}})}));
import {Header} from './header';

beforeEach(()=>{
  Object.assign(state,{
    role:'platform_owner',
    id:'user-1',
    organization_id:'org-1',
    status:'active',
    pathname:'/dashboard',
    assistantPanelOpen:false,
  });
  state.sync.mockReset();
  state.open.mockReset();
  state.mobileToggle.mockReset();
  state.assistantToggle.mockReset();
  state.hasUnsyncedDraft.mockReset().mockResolvedValue(false);
  state.clearAiPointers.mockReset();
  state.clearCachedSession.mockReset().mockResolvedValue(undefined);
  state.clearOfflineAuthSession.mockReset();
  state.signOut.mockReset().mockResolvedValue({error:null});
  state.push.mockReset();
  state.setUser.mockReset();
});

it('hides merchant upload actions for platform owners while preserving merchant sync and navigation search',async()=>{
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  try {
    await act(()=>root.render(<Header />));
    expect(host.querySelector('[aria-label="Upload pending data"]')).toBeNull();
    expect(host.querySelector('[data-assistant-header-trigger]')).toBeNull();
    expect(host.textContent).toContain('Platform overview');
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn().mockReturnValue({matches:true}),
    });
    await act(()=>host.querySelector<HTMLButtonElement>('[aria-label="Toggle menu"]')!.click());
    expect(state.mobileToggle).toHaveBeenCalledOnce();
    await act(()=>host.querySelector<HTMLButtonElement>('[aria-label="Open search"]')!.click());
    expect(state.open).toHaveBeenCalledWith(true);
    state.role='business_owner';await act(()=>root.render(<Header />));
    await act(()=>host.querySelector<HTMLButtonElement>('[aria-label="Upload pending data"]')!.click());
    expect(state.sync).toHaveBeenCalledWith(true);
    const docked=host.querySelector<HTMLButtonElement>('[data-assistant-header-trigger]')!;
    expect(docked).not.toBeNull();
    expect(docked.className).toContain('h-11');
    expect(docked.className).toContain('w-11');
    expect(docked.className).toContain('lg:hidden');
    await act(()=>docked.click());
    expect(state.assistantToggle).toHaveBeenCalledOnce();
    state.pathname='/assistant';await act(()=>root.render(<Header />));
    expect(host.querySelector('[data-assistant-header-trigger]')).toBeNull();
    state.pathname='/pos';await act(()=>root.render(<Header />));
    expect(host.querySelector('[data-assistant-header-trigger]')).toBeNull();
  }finally{await act(()=>root.unmount());host.remove();}
});

it('warns on explicit sign-out when unsynced stock review draft edits exist and clears AI pointers on sign-out',async()=>{
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
  state.role='business_owner';
  state.hasUnsyncedDraft.mockResolvedValue(true);
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  try{
    await act(()=>root.render(<Header />));
    const signOutBtn=Array.from(host.querySelectorAll('button')).find(btn=>btn.textContent?.includes('sign_out'))!;
    await act(async()=>{signOutBtn.click();});
    expect(state.hasUnsyncedDraft).toHaveBeenCalledWith({ownerId:'user-1',organizationId:'org-1'});
    expect(state.signOut).not.toHaveBeenCalled();
    expect(state.clearAiPointers).not.toHaveBeenCalled();
    const dialog=document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain('Unsaved stock review edits on this device');
    await act(async()=>{
      Array.from(dialog.querySelectorAll('button')).find(btn=>btn.textContent==='Stay signed in')!.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(state.signOut).not.toHaveBeenCalled();
    expect(state.clearAiPointers).not.toHaveBeenCalled();
    await act(async()=>{signOutBtn.click();});
    const confirmDialog=document.querySelector('[role="dialog"]')!;
    await act(async()=>{
      Array.from(confirmDialog.querySelectorAll('button')).find(btn=>btn.textContent==='Sign out anyway')!.click();
    });
    expect(state.clearAiPointers).toHaveBeenCalledOnce();
    expect(state.clearCachedSession).toHaveBeenCalledWith('user-1');
    expect(state.clearOfflineAuthSession).toHaveBeenCalledOnce();
    expect(state.signOut).toHaveBeenCalledOnce();
    expect(state.setUser).toHaveBeenCalledWith(null);
    expect(state.push).toHaveBeenCalledWith('/login');
  }finally{await act(()=>root.unmount());host.remove();}
});

it('signs out immediately and clears AI pointers when no unsynced draft edits exist',async()=>{
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
  state.role='business_owner';
  state.hasUnsyncedDraft.mockResolvedValue(false);
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  try{
    await act(()=>root.render(<Header />));
    const signOutBtn=Array.from(host.querySelectorAll('button')).find(btn=>btn.textContent?.includes('sign_out'))!;
    await act(async()=>{signOutBtn.click();});
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(state.clearAiPointers).toHaveBeenCalledOnce();
    expect(state.signOut).toHaveBeenCalledOnce();
    expect(state.push).toHaveBeenCalledWith('/login');
  }finally{await act(()=>root.unmount());host.remove();}
});
